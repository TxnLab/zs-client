import { sha256 } from '@noble/hashes/sha2.js'
import { base64urlnopad } from '@scure/base'
import { describe, expect, it } from 'vitest'

import type { ConnectorConnection } from './connection-store.ts'
import {
  ProbeOAuthProvider,
  ReauthorizationRequiredError,
  connectVendor,
  isCallAllowed,
  probeCallNames,
  refreshConnection,
  runSession,
  type ProbeEvent,
  type ProbeHooks,
  type ToolSummary,
} from './probe.ts'
import type { ConnectorVendor } from './vendors.ts'

// A scripted vendor: authorization server + MCP server on one origin, shaped
// on what Linear and Notion actually returned to curl on 2026-09-25. Where the
// two differ is the point of the tests — Linear's 401 exposes
// WWW-Authenticate to JS, Notion's does not, and only Linear advertises RFC 9207
// `iss` on the authorization response.

type SessionMode = 'stateless' | 'exposed' | 'hidden'

interface Script {
  origin: string
  exposeWwwAuthenticate: boolean
  issParameterSupported: boolean
  scopes: string[]
  session: SessionMode
  refreshRotates: boolean
  /** Access tokens the MCP server treats as expired. */
  expired?: Set<string>
}

interface Recorded {
  method: string
  url: URL
  headers: Headers
  body: string | null
}

const CLIENT_ID = 'client-xyz-registered'
const CODE = 'the-authorization-code'

function json(body: unknown, init: ResponseInit = {}): Response {
  return new Response(JSON.stringify(body), {
    ...init,
    headers: { 'content-type': 'application/json', ...(init.headers as Record<string, string>) },
  })
}

function scriptedVendor(script: Script) {
  const calls: Recorded[] = []
  let tokenSeq = 0
  const server = `${script.origin}/mcp`
  const fetchImpl = async (input: string | URL, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input))
    const method = (init?.method ?? 'GET').toUpperCase()
    const headers = new Headers(init?.headers)
    const body = init?.body == null ? null : String(init.body)
    calls.push({ method, url, headers, body })
    const path = url.pathname

    if (path === '/.well-known/oauth-protected-resource/mcp') {
      return json({
        resource: server,
        authorization_servers: [script.origin],
        scopes_supported: script.scopes,
        bearer_methods_supported: ['header'],
      })
    }
    if (path === '/.well-known/oauth-authorization-server') {
      return json({
        issuer: script.origin,
        authorization_endpoint: `${script.origin}/authorize`,
        token_endpoint: `${script.origin}/token`,
        registration_endpoint: `${script.origin}/register`,
        response_types_supported: ['code'],
        grant_types_supported: ['authorization_code', 'refresh_token'],
        token_endpoint_auth_methods_supported: ['none'],
        code_challenge_methods_supported: ['S256'],
        ...(script.issParameterSupported
          ? { authorization_response_iss_parameter_supported: true }
          : {}),
      })
    }
    if (path.startsWith('/.well-known/')) return new Response(null, { status: 404 })
    if (path === '/register' && method === 'POST') {
      return json({ ...JSON.parse(body ?? '{}'), client_id: CLIENT_ID }, { status: 201 })
    }
    if (path === '/token' && method === 'POST') {
      const form = new URLSearchParams(body ?? '')
      tokenSeq += 1
      if (form.get('grant_type') === 'authorization_code') {
        if (form.get('code') !== CODE || !form.get('code_verifier')) {
          return json({ error: 'invalid_grant' }, { status: 400 })
        }
        return json({
          access_token: `AT-${tokenSeq}`,
          token_type: 'bearer',
          expires_in: 3600,
          refresh_token: `RT-${tokenSeq}`,
        })
      }
      if (form.get('grant_type') === 'refresh_token') {
        return json({
          access_token: `AT-${tokenSeq}`,
          token_type: 'bearer',
          expires_in: 7200,
          ...(script.refreshRotates ? { refresh_token: `RT-${tokenSeq}` } : {}),
        })
      }
      return json({ error: 'unsupported_grant_type' }, { status: 400 })
    }
    if (path === '/mcp') {
      const bearer = headers.get('authorization')?.replace(/^Bearer /i, '')
      if (!bearer || script.expired?.has(bearer)) {
        return json(
          { error: 'invalid_token' },
          {
            status: 401,
            headers: script.exposeWwwAuthenticate
              ? {
                  'www-authenticate': `Bearer realm="OAuth", resource_metadata="${script.origin}/.well-known/oauth-protected-resource/mcp"`,
                }
              : {},
          },
        )
      }
      if (method === 'GET') return new Response(null, { status: 405 })
      if (method === 'DELETE') return new Response(null, { status: 200 })
      const msg = JSON.parse(body ?? '{}') as {
        id?: number
        method: string
        params?: { name?: string }
      }
      if (msg.method === 'initialize') {
        // `hidden`: the server issues a session but the CORS filter hides it,
        // which from JS is indistinguishable from not sending one at all.
        const sessionHeader: Record<string, string> =
          script.session === 'exposed' ? { 'mcp-session-id': 'sess-1' } : {}
        return json(
          {
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              protocolVersion: '2025-11-25',
              capabilities: { tools: {} },
              serverInfo: { name: 'scripted', version: '1.0.0' },
            },
          },
          { headers: sessionHeader },
        )
      }
      if (script.session !== 'stateless' && headers.get('mcp-session-id') !== 'sess-1') {
        return json(
          { jsonrpc: '2.0', error: { code: -32000, message: 'Bad Request: No valid session ID' } },
          { status: 400 },
        )
      }
      if (msg.method.startsWith('notifications/')) return new Response(null, { status: 202 })
      if (msg.method === 'tools/list') {
        return json({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            tools: [
              {
                name: 'list_issues',
                description: 'List issues in the workspace.',
                inputSchema: { type: 'object', properties: { limit: { type: 'number' } } },
                annotations: { readOnlyHint: true },
              },
              {
                name: 'save_issue',
                description: 'Create or update an issue.',
                inputSchema: { type: 'object' },
                annotations: { readOnlyHint: false, destructiveHint: false },
              },
            ],
          },
        })
      }
      if (msg.method === 'tools/call') {
        return json({
          jsonrpc: '2.0',
          id: msg.id,
          result: { content: [{ type: 'text', text: `called ${msg.params?.name}` }] },
        })
      }
    }
    return new Response(null, { status: 404 })
  }
  return { calls, fetchImpl, server }
}

function vendorFor(origin: string, scope?: string): ConnectorVendor {
  return {
    id: 'linear',
    label: 'Scripted',
    serverUrl: `${origin}/mcp`,
    scope,
    probeCalls: [{ tool: 'list_issues', args: { limit: 5 } }],
  }
}

const REDIRECT = 'http://localhost:3000/connectors/callback'

function harness(script: Script, scope?: string) {
  const vendor = scriptedVendor(script)
  const events: ProbeEvent[] = []
  const persisted: ConnectorConnection[] = []
  const hooks: ProbeHooks = {
    vendor: vendorFor(script.origin, scope),
    redirectUrl: REDIRECT,
    emit: (e) => events.push(e),
    persist: async (c) => {
      persisted.push(structuredClone(c))
    },
    fetchImpl: vendor.fetchImpl,
  }
  return { ...vendor, events, persisted, hooks }
}

const LINEAR: Script = {
  origin: 'https://mcp.linear.test',
  exposeWwwAuthenticate: true,
  issParameterSupported: true,
  scopes: ['read', 'write'],
  session: 'stateless',
  refreshRotates: true,
}

const NOTION: Script = {
  origin: 'https://mcp.notion.test',
  exposeWwwAuthenticate: false,
  issParameterSupported: false,
  scopes: ['default'],
  session: 'stateless',
  refreshRotates: false,
}

/** Drives a connect to completion, answering the popup the way the callback page would. */
async function connect(
  h: ReturnType<typeof harness>,
  callback?: (state: string) => URLSearchParams,
) {
  const popup = { location: { href: '' } } as unknown as Window
  let authorizeUrl: URL | null = null
  let flowState = ''
  const outcome = await connectVendor(h.hooks, {
    popup,
    awaitCallback: async (state) => {
      authorizeUrl = new URL(popup.location.href)
      flowState = state
      return {
        params:
          callback?.(state) ??
          new URLSearchParams({ code: CODE, state, iss: new URL(h.hooks.vendor.serverUrl).origin }),
        channel: 'postMessage',
      }
    },
  })
  return { outcome, authorizeUrl: authorizeUrl as unknown as URL, flowState }
}

describe('connectVendor — PKCE', () => {
  it('sends an S256 challenge that the token request later proves with its verifier', async () => {
    const h = harness(LINEAR, 'read')
    const { authorizeUrl } = await connect(h)

    expect(authorizeUrl.origin + authorizeUrl.pathname).toBe('https://mcp.linear.test/authorize')
    expect(authorizeUrl.searchParams.get('code_challenge_method')).toBe('S256')
    const challenge = authorizeUrl.searchParams.get('code_challenge')

    const tokenCall = h.calls.find((c) => c.url.pathname === '/token')
    const form = new URLSearchParams(tokenCall?.body ?? '')
    const verifier = form.get('code_verifier') ?? ''
    // RFC 7636 §4.1: 43–128 chars of the unreserved set.
    expect(verifier).toMatch(/^[A-Za-z0-9\-._~]{43,128}$/)
    expect(base64urlnopad.encode(sha256(new TextEncoder().encode(verifier)))).toBe(challenge)
    expect(form.get('grant_type')).toBe('authorization_code')
    expect(form.get('client_id')).toBe(CLIENT_ID)
    expect(form.get('redirect_uri')).toBe(REDIRECT)
  })

  it('uses a fresh verifier and state per flow', async () => {
    const a = await connect(harness(LINEAR, 'read'))
    const b = await connect(harness(LINEAR, 'read'))
    expect(a.authorizeUrl.searchParams.get('code_challenge')).not.toBe(
      b.authorizeUrl.searchParams.get('code_challenge'),
    )
    expect(a.flowState).not.toBe(b.flowState)
    expect(a.flowState.length).toBeGreaterThanOrEqual(43)
  })

  it('puts our state, our redirect, the resource indicator and the narrowed scope on the authorize URL', async () => {
    const h = harness(LINEAR, 'read')
    const { authorizeUrl, flowState } = await connect(h)
    const q = authorizeUrl.searchParams
    expect(q.get('state')).toBe(flowState)
    expect(q.get('redirect_uri')).toBe(REDIRECT)
    expect(q.get('client_id')).toBe(CLIENT_ID)
    expect(q.get('resource')).toBe('https://mcp.linear.test/mcp')
    // The resource advertises `read write`; the probe must ask for `read` only.
    expect(q.get('scope')).toBe('read')
  })

  it('registers as a public client with the callback as its only redirect', async () => {
    const h = harness(LINEAR, 'read')
    await connect(h)
    const reg = JSON.parse(h.calls.find((c) => c.url.pathname === '/register')?.body ?? '{}')
    expect(reg).toMatchObject({
      token_endpoint_auth_method: 'none',
      redirect_uris: [REDIRECT],
      grant_types: ['authorization_code', 'refresh_token'],
    })
  })
})

describe('connectVendor — discovery', () => {
  it('follows resource_metadata from a readable WWW-Authenticate (Linear shape)', async () => {
    const h = harness(LINEAR, 'read')
    const { outcome } = await connect(h)
    expect(outcome.unauthenticated).toEqual({
      status: 401,
      wwwAuthenticateReadable: true,
      resourceMetadataFromHeader: true,
    })
    const d = outcome.connection.discovery
    expect(d.authorizationServerUrl).toBe('https://mcp.linear.test')
    expect(d.authorizationServerMetadata).toMatchObject({
      issuer: 'https://mcp.linear.test',
      token_endpoint: 'https://mcp.linear.test/token',
      registration_endpoint: 'https://mcp.linear.test/register',
    })
    expect(d.resourceMetadata?.resource).toBe('https://mcp.linear.test/mcp')
  })

  it('falls back to path-aware well-known discovery when WWW-Authenticate is hidden (Notion shape)', async () => {
    const h = harness(NOTION)
    const { outcome } = await connect(h, (state) => new URLSearchParams({ code: CODE, state }))
    expect(outcome.unauthenticated).toEqual({
      status: 401,
      wwwAuthenticateReadable: false,
      resourceMetadataFromHeader: false,
    })
    expect(
      h.calls.some((c) => c.url.pathname === '/.well-known/oauth-protected-resource/mcp'),
    ).toBe(true)
    expect(outcome.connection.discovery.authorizationServerMetadata?.token_endpoint).toBe(
      'https://mcp.notion.test/token',
    )
  })

  it('seals tokens, client and endpoints, with expiry derived from expires_in', async () => {
    const h = harness(LINEAR, 'read')
    const before = Date.now()
    const { outcome } = await connect(h)
    expect(h.persisted).toHaveLength(1)
    const c = h.persisted[0]
    expect(c).toMatchObject({
      vendorId: 'linear',
      serverUrl: 'https://mcp.linear.test/mcp',
      client: { client_id: CLIENT_ID },
      tokens: { access_token: 'AT-1', refresh_token: 'RT-1', expires_in: 3600 },
    })
    expect(c.expiresAt).toBeGreaterThanOrEqual(before + 3600_000)
    expect(c.expiresAt).toBeLessThanOrEqual(Date.now() + 3600_000)
    expect(outcome.connection.tokens.access_token).toBe('AT-1')
    // The verifier and state belong to the flow, not to the stored connection.
    expect(JSON.stringify(c)).not.toContain('code_verifier')
  })

  it('never puts a token, code, verifier or state into the event log', async () => {
    const h = harness(LINEAR, 'read')
    const { flowState } = await connect(h)
    const verifier = new URLSearchParams(
      h.calls.find((c) => c.url.pathname === '/token')?.body ?? '',
    ).get('code_verifier')
    const logged = JSON.stringify(h.events)
    for (const secret of ['AT-1', 'RT-1', CODE, verifier as string, flowState]) {
      expect(logged).not.toContain(secret)
    }
  })
})

describe('connectVendor — callback checks', () => {
  it('refuses a code whose iss names a different authorization server, before redeeming it', async () => {
    const h = harness(LINEAR, 'read')
    await expect(
      connect(h, (state) => new URLSearchParams({ code: CODE, state, iss: 'https://evil.test' })),
    ).rejects.toThrow(/Issuer mismatch/)
    expect(h.calls.some((c) => c.url.pathname === '/token')).toBe(false)
    expect(h.persisted).toHaveLength(0)
  })

  it('reports a refused authorization without calling the token endpoint', async () => {
    const h = harness(LINEAR, 'read')
    await expect(
      connect(h, (state) => new URLSearchParams({ error: 'access_denied', state })),
    ).rejects.toThrow(/authorization refused: access_denied/)
    expect(h.calls.some((c) => c.url.pathname === '/token')).toBe(false)
  })
})

describe('runSession — Mcp-Session-Id verdict', () => {
  async function connected(script: Script) {
    const h = harness(script, 'read')
    const { outcome } = await connect(
      h,
      (state) => new URLSearchParams({ code: CODE, state, iss: script.origin }),
    )
    return { h, connection: outcome.connection }
  }

  it('stateless: lists tools and makes the read-only probe call', async () => {
    const { h, connection } = await connected(LINEAR)
    const out = await runSession(h.hooks, connection)
    expect(out.error).toBeNull()
    expect(out.verdict).toEqual({ kind: 'stateless' })
    expect(out.transportSessionId).toBe(false)
    expect(out.serverInfo).toBe('scripted 1.0.0')
    expect(out.tools?.map((t) => t.name)).toEqual(['list_issues', 'save_issue'])
    expect(out.tools?.[0].descriptionLength).toBe('List issues in the workspace.'.length)
    expect(out.call).toEqual({ tool: 'list_issues', isError: false, preview: 'called list_issues' })
  })

  it('exposed: the session id reaches the transport and rides the follow-ups', async () => {
    const { h, connection } = await connected({ ...LINEAR, session: 'exposed' })
    const out = await runSession(h.hooks, connection)
    expect(out.error).toBeNull()
    expect(out.verdict).toEqual({ kind: 'exposed' })
    expect(out.transportSessionId).toBe(true)
    expect(out.readableHeaders).toContain('mcp-session-id')
  })

  it('hidden: a stateful server behind an unreadable header is the explicit STOP, not a generic error', async () => {
    const { h, connection } = await connected({ ...LINEAR, session: 'hidden' })
    const out = await runSession(h.hooks, connection)
    expect(out.verdict).toEqual({
      kind: 'blocked',
      status: 400,
      step: 'mcp notifications/initialized',
    })
    expect(h.events.some((e) => e.kind === 'note' && e.level === 'stop')).toBe(true)
  })

  it('reuses a sealed connection with no registration or authorization', async () => {
    const { h, connection } = await connected(LINEAR)
    const before = h.calls.length
    await runSession(h.hooks, connection)
    const after = h.calls.slice(before)
    expect(after.some((c) => c.url.pathname === '/register' || c.url.pathname === '/token')).toBe(
      false,
    )
  })

  it('refreshes an expired sealed token through the transport and re-seals it', async () => {
    const script: Script = { ...LINEAR, expired: new Set(['AT-1']) }
    const { h, connection } = await connected(script)
    const out = await runSession(h.hooks, connection)
    expect(out.error).toBeNull()
    expect(out.initialized).toBe(true)
    const refreshCall = h.calls.find(
      (c) => new URLSearchParams(c.body ?? '').get('grant_type') === 'refresh_token',
    )
    expect(refreshCall).toBeDefined()
    expect(h.persisted.at(-1)?.tokens.access_token).toBe('AT-2')
  })

  it('asks for a reconnect, never a surprise popup, when an expired token cannot be refreshed', async () => {
    const script: Script = { ...LINEAR, expired: new Set(['AT-1']) }
    const { h, connection } = await connected(script)
    const bare = { ...connection, tokens: { ...connection.tokens, refresh_token: undefined } }
    const before = h.calls.length
    const out = await runSession(h.hooks, bare)
    expect(out.initialized).toBe(false)
    expect(out.error).toMatch(/Connect again/)
    const after = h.calls.slice(before)
    expect(after.some((c) => c.url.pathname === '/token' || c.url.pathname === '/register')).toBe(
      false,
    )
  })

  it('refuses a picked tool that is not read-only, without calling it', async () => {
    const { h, connection } = await connected(LINEAR)
    const out = await runSession(h.hooks, connection, { tool: 'save_issue', args: {} })
    expect(out.error).toMatch(/refusing save_issue/)
    expect(out.call).toBeNull()
    expect(h.calls.some((c) => c.body?.includes('"tools/call"'))).toBe(false)
  })
})

describe('refreshConnection', () => {
  it('keeps the old refresh token when the vendor does not rotate (RFC 6749 §6)', async () => {
    const h = harness(NOTION)
    const { outcome } = await connect(h, (state) => new URLSearchParams({ code: CODE, state }))
    const res = await refreshConnection(h.hooks, outcome.connection)
    expect(res).toMatchObject({ ok: true, rotated: false, expiresIn: 7200 })
    expect(h.persisted.at(-1)?.tokens).toMatchObject({
      access_token: 'AT-2',
      refresh_token: 'RT-1',
    })
  })

  it('stores the new refresh token when the vendor rotates', async () => {
    const h = harness(LINEAR, 'read')
    const { outcome } = await connect(h)
    const res = await refreshConnection(h.hooks, outcome.connection)
    expect(res).toMatchObject({ ok: true, rotated: true })
    expect(h.persisted.at(-1)?.tokens).toMatchObject({
      access_token: 'AT-2',
      refresh_token: 'RT-2',
    })
  })

  it('reports a missing refresh token instead of calling the endpoint', async () => {
    const h = harness(LINEAR, 'read')
    const { outcome } = await connect(h)
    const bare = {
      ...outcome.connection,
      tokens: { ...outcome.connection.tokens, refresh_token: undefined },
    }
    const before = h.calls.length
    expect((await refreshConnection(h.hooks, bare)).ok).toBe(false)
    expect(h.calls.length).toBe(before)
  })
})

// The redirect URI moved from /dev/connectors/callback to /connectors/callback
// with no migration. That holds because only an interactive connect ever
// sends a redirect URI, and it registers a new client each time; a saved
// connection only refreshes, and a refresh grant carries none (RFC 6749 §6).
describe('a changed redirect URI', () => {
  const OLD = 'http://localhost:3000/dev/connectors/callback'
  const NEW = 'http://localhost:3000/connectors/callback'

  async function savedUnderOld(script: Script) {
    const h = harness(script, 'read')
    const old = { ...h, hooks: { ...h.hooks, redirectUrl: OLD } }
    const { outcome } = await connect(old)
    return {
      h,
      connection: outcome.connection,
      now: { ...h, hooks: { ...h.hooks, redirectUrl: NEW } },
    }
  }

  const sentRedirect = (c: { body?: string | null }) =>
    (c.body ?? '').includes('redirect_uri') || (c.body ?? '').includes(encodeURIComponent(OLD))

  it('a reconnect registers a new client with the current redirect URI', async () => {
    const { h, now } = await savedUnderOld(LINEAR)
    const { authorizeUrl } = await connect(now)
    const regs = h.calls.filter((c) => c.url.pathname === '/register')
    expect(regs).toHaveLength(2)
    expect(JSON.parse(regs[1].body ?? '{}').redirect_uris).toEqual([NEW])
    expect(authorizeUrl.searchParams.get('redirect_uri')).toBe(NEW)
    const exchanges = h.calls.filter(
      (c) => new URLSearchParams(c.body ?? '').get('grant_type') === 'authorization_code',
    )
    expect(new URLSearchParams(exchanges[1].body ?? '').get('redirect_uri')).toBe(NEW)
  })

  it('a saved connection refreshes without registering or sending a redirect URI', async () => {
    const { h, connection, now } = await savedUnderOld({ ...LINEAR, expired: new Set(['AT-1']) })
    const before = h.calls.length
    const session = await runSession(now.hooks, connection)
    expect(session.error).toBeNull()
    const refreshed = await refreshConnection(now.hooks, connection)
    expect(refreshed.ok).toBe(true)
    const after = h.calls.slice(before)
    const refreshes = after.filter(
      (c) => new URLSearchParams(c.body ?? '').get('grant_type') === 'refresh_token',
    )
    expect(refreshes).toHaveLength(2)
    expect(refreshes.some(sentRedirect)).toBe(false)
    expect(after.some((c) => c.url.pathname === '/register')).toBe(false)
  })

  it('a seeded provider never starts an authorization', async () => {
    const { connection, now } = await savedUnderOld(LINEAR)
    const provider = new ProbeOAuthProvider(now.hooks, connection)
    expect(provider.popup).toBeNull()
    expect(() =>
      provider.redirectToAuthorization(new URL('https://mcp.linear.test/authorize')),
    ).toThrow(ReauthorizationRequiredError)
  })
})

describe('isCallAllowed', () => {
  const vendor = vendorFor('https://x.test')
  const tool = (over: Partial<ToolSummary>): ToolSummary => ({
    name: 'some_tool',
    descriptionLength: 0,
    definitionBytes: 0,
    readOnlyHint: null,
    destructiveHint: null,
    ...over,
  })

  it('needs positive evidence: a readOnlyHint, or a tool we named in advance', () => {
    expect(isCallAllowed(tool({ readOnlyHint: true }), probeCallNames(vendor))).toBe(true)
    expect(isCallAllowed(tool({ name: 'list_issues' }), probeCallNames(vendor))).toBe(true)
    expect(isCallAllowed(tool({}), probeCallNames(vendor))).toBe(false)
  })

  it('lets the server veto even a tool we named', () => {
    expect(
      isCallAllowed(tool({ name: 'list_issues', readOnlyHint: false }), probeCallNames(vendor)),
    ).toBe(false)
    expect(
      isCallAllowed(tool({ name: 'list_issues', destructiveHint: true }), probeCallNames(vendor)),
    ).toBe(false)
    expect(
      isCallAllowed(tool({ readOnlyHint: true, destructiveHint: true }), probeCallNames(vendor)),
    ).toBe(false)
  })
})
