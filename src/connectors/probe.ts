// The connectors probe's protocol driver, on the official MCP TypeScript SDK.
//
// Reached ONLY through a dynamic `import()` from `/dev/connectors`: the SDK and
// its zod schemas are a few hundred KB, and a static import from anywhere in
// the app graph would hoist them into the main bundle.
//
// Why the SDK's `auth()` is called directly rather than left to the transport's
// own 401 handling: the transport requests whatever scope the resource
// advertises, and for Linear that is `read write`. Driving the first leg here
// lets the probe ask for `read`, so the token itself cannot write.
//
// Every secret stays in memory or inside the sealed record. The PKCE verifier
// and the OAuth state never leave this module's provider object (the popup
// keeps the page alive across the redirect, so neither needs storage), tokens
// go only to `persist` (sealed) and to the SDK's Authorization header, and the
// log gets names and numbers, never values.

import {
  auth,
  Client,
  extractWWWAuthenticateParams,
  refreshAuthorization,
  StreamableHTTPClientTransport,
  type OAuthClientMetadata,
  type OAuthClientProvider,
  type OAuthDiscoveryState,
  type StoredOAuthClientInformation,
  type StoredOAuthTokens,
  type Tool,
} from '@modelcontextprotocol/client'

import { isCallAllowed, summarizeTool, type ToolSummary } from './tool-policy.ts'

import type { ConnectorConnection } from './connection-store.ts'
import type { CallbackChannel } from './oauth-callback.ts'
import {
  createLoggingFetch,
  readableMcpHeaders,
  sessionVerdict,
  type ProbeFetchEntry,
  type SessionVerdict,
} from './probe-log.ts'
import type { ConnectorVendor, ProbeCall } from './vendors.ts'

export { isCallAllowed, summarizeTool, type ToolSummary }

type FetchLike = (url: string | URL, init?: RequestInit) => Promise<Response>

export type NoteLevel = 'info' | 'ok' | 'warn' | 'error' | 'stop'

export type ProbeEvent =
  | { kind: 'note'; at: number; level: NoteLevel; text: string }
  | { kind: 'fetch'; entry: ProbeFetchEntry }

export interface ProbeHooks {
  vendor: ConnectorVendor
  redirectUrl: string
  emit: (event: ProbeEvent) => void
  /** Seals and stores the connection. Called on every token save, refreshes included. */
  persist: (connection: ConnectorConnection) => Promise<void>
  /** Tests substitute a scripted server; the page leaves it unset. */
  fetchImpl?: FetchLike
}

/** Enough of a client id to tell two registrations apart, not enough to reuse one. */
export function redactId(id: string): string {
  return id.length <= 8 ? '…' : `${id.slice(0, 6)}…(${id.length} chars)`
}

function note(hooks: ProbeHooks, level: NoteLevel, text: string): void {
  hooks.emit({ kind: 'note', at: Date.now(), level, text })
}

function loggingFetch(hooks: ProbeHooks, sink?: ProbeFetchEntry[]): FetchLike {
  return createLoggingFetch(
    hooks.vendor.serverUrl,
    (entry) => {
      sink?.push(entry)
      hooks.emit({ kind: 'fetch', entry })
    },
    hooks.fetchImpl,
  )
}

export class ReauthorizationRequiredError extends Error {
  constructor() {
    super('The stored connection can no longer be refreshed — Connect again.')
    this.name = 'ReauthorizationRequiredError'
  }
}

/**
 * The SDK's storage seam, backed by memory plus the sealed record.
 *
 * Its methods may be async, which is what lets it sit on top of the rootKey
 * seal at all; the probe keeps the working copy in memory and seals on every
 * token save, so a refresh the transport performs on its own (a 401 mid-run)
 * lands in storage exactly like one the page asked for.
 */
export class ProbeOAuthProvider implements OAuthClientProvider {
  /** Set only for an interactive connect. Without it a re-auth is an error, not a surprise popup. */
  popup: Window | null = null
  expiresAt: number | null
  private verifier: string | null = null
  private readonly stateValue: string
  private discovery: OAuthDiscoveryState | undefined
  private client: StoredOAuthClientInformation | undefined
  private tokenSet: StoredOAuthTokens | undefined

  constructor(
    private readonly hooks: ProbeHooks,
    seed?: ConnectorConnection,
  ) {
    const bytes = crypto.getRandomValues(new Uint8Array(32))
    this.stateValue = btoa(String.fromCharCode(...bytes))
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=+$/, '')
    this.discovery = seed?.discovery
    this.client = seed?.client
    this.tokenSet = seed?.tokens
    this.expiresAt = seed?.expiresAt ?? null
  }

  get redirectUrl(): string {
    return this.hooks.redirectUrl
  }

  get clientMetadata(): OAuthClientMetadata {
    return {
      client_name: 'ZeroSignal',
      redirect_uris: [this.hooks.redirectUrl],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      // A public client: a browser can hold no secret worth the name.
      token_endpoint_auth_method: 'none',
      ...(this.hooks.vendor.scope ? { scope: this.hooks.vendor.scope } : {}),
    }
  }

  state(): string {
    return this.stateValue
  }

  clientInformation(): StoredOAuthClientInformation | undefined {
    return this.client
  }

  saveClientInformation(info: StoredOAuthClientInformation): void {
    this.client = info
    note(
      this.hooks,
      'ok',
      `DCR: registered public client ${redactId(info.client_id)} (auth method: ${
        'token_endpoint_auth_method' in info ? String(info.token_endpoint_auth_method) : 'n/a'
      })`,
    )
  }

  tokens(): StoredOAuthTokens | undefined {
    return this.tokenSet
  }

  async saveTokens(tokens: StoredOAuthTokens): Promise<void> {
    // RFC 6749 §6: a refresh response may omit `refresh_token`, meaning "keep
    // the one you have". The SDK saves the response as-is, so without this a
    // vendor that does not rotate would lose its refresh token on the first
    // refresh and force a full re-auth one access-token lifetime later.
    const refresh_token = tokens.refresh_token ?? this.tokenSet?.refresh_token
    this.tokenSet = { ...tokens, ...(refresh_token ? { refresh_token } : {}) }
    this.expiresAt =
      typeof tokens.expires_in === 'number' ? Date.now() + tokens.expires_in * 1000 : null
    const connection = this.toConnection()
    if (connection) await this.hooks.persist(connection)
  }

  redirectToAuthorization(authorizationUrl: URL): void {
    if (!this.popup) throw new ReauthorizationRequiredError()
    // The popup was opened blank inside the click handler; navigating it now,
    // after discovery and registration, keeps it clear of popup blockers.
    this.popup.location.href = authorizationUrl.href
    note(
      this.hooks,
      'info',
      `PKCE S256 authorize opened in popup (${authorizationUrl.origin}${authorizationUrl.pathname})`,
    )
  }

  saveCodeVerifier(codeVerifier: string): void {
    this.verifier = codeVerifier
  }

  codeVerifier(): string {
    if (!this.verifier) throw new Error('no PKCE verifier for this flow')
    return this.verifier
  }

  saveDiscoveryState(state: OAuthDiscoveryState): void {
    this.discovery = state
  }

  discoveryState(): OAuthDiscoveryState | undefined {
    return this.discovery
  }

  invalidateCredentials(scope: 'all' | 'client' | 'tokens' | 'verifier' | 'discovery'): void {
    if (scope === 'all' || scope === 'tokens') this.tokenSet = undefined
    if (scope === 'all' || scope === 'client') this.client = undefined
    if (scope === 'all' || scope === 'verifier') this.verifier = null
    if (scope === 'all' || scope === 'discovery') this.discovery = undefined
  }

  toConnection(): ConnectorConnection | null {
    if (!this.client || !this.tokenSet || !this.discovery) return null
    return {
      vendorId: this.hooks.vendor.id,
      serverUrl: this.hooks.vendor.serverUrl,
      client: this.client,
      tokens: this.tokenSet,
      expiresAt: this.expiresAt,
      discovery: this.discovery,
      savedAt: Date.now(),
    }
  }
}

// ─── Connect: discovery → DCR → PKCE popup → token ──────────────────

export interface ConnectOutcome {
  unauthenticated: {
    status: number | null
    wwwAuthenticateReadable: boolean
    resourceMetadataFromHeader: boolean
  }
  callbackChannel: CallbackChannel
  connection: ConnectorConnection
}

export async function connectVendor(
  hooks: ProbeHooks,
  opts: {
    popup: Window
    awaitCallback: (state: string) => Promise<{ params: URLSearchParams; channel: CallbackChannel }>
  },
): Promise<ConnectOutcome> {
  const fetchFn = loggingFetch(hooks)
  const serverUrl = hooks.vendor.serverUrl

  note(hooks, 'info', '1. Unauthenticated initialize (expect 401 + WWW-Authenticate)')
  let resourceMetadataUrl: URL | undefined
  const unauthenticated = {
    status: null as number | null,
    wwwAuthenticateReadable: false,
    resourceMetadataFromHeader: false,
  }
  try {
    const res = await fetchFn(serverUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 0,
        method: 'initialize',
        params: {
          protocolVersion: '2025-11-25',
          capabilities: {},
          clientInfo: { name: 'zerosignal-connectors', version: '0.0.0' },
        },
      }),
    })
    unauthenticated.status = res.status
    unauthenticated.wwwAuthenticateReadable = res.headers.has('www-authenticate')
    resourceMetadataUrl = extractWWWAuthenticateParams(res).resourceMetadataUrl
    unauthenticated.resourceMetadataFromHeader = resourceMetadataUrl !== undefined
    void res.body?.cancel()
    note(
      hooks,
      unauthenticated.wwwAuthenticateReadable ? 'ok' : 'warn',
      unauthenticated.wwwAuthenticateReadable
        ? `401 with readable WWW-Authenticate${resourceMetadataUrl ? ' (resource_metadata present)' : ''}`
        : `${res.status}: WWW-Authenticate NOT readable from JS — falling back to /.well-known discovery`,
    )
  } catch (err) {
    // The well-known fallback may still work, and where it fails is the finding.
    note(
      hooks,
      'error',
      `unauthenticated request blocked: ${String(err)} — trying /.well-known anyway`,
    )
  }

  note(
    hooks,
    'info',
    '2. Discovery (RFC 9728 → RFC 8414) and dynamic client registration (RFC 7591)',
  )
  const provider = new ProbeOAuthProvider(hooks)
  provider.popup = opts.popup
  const first = await auth(provider, {
    serverUrl,
    resourceMetadataUrl,
    scope: hooks.vendor.scope,
    fetchFn,
  })
  const discovery = provider.discoveryState()
  if (discovery?.authorizationServerMetadata) {
    const m = discovery.authorizationServerMetadata
    note(
      hooks,
      'ok',
      `AS ${m.issuer}: authorize ${m.authorization_endpoint}, token ${m.token_endpoint}, register ${m.registration_endpoint ?? '—'}`,
    )
  }
  if (first !== 'REDIRECT') throw new Error(`expected an authorization redirect, got ${first}`)

  note(hooks, 'info', '3. Waiting for the popup to return an authorization code…')
  const { params, channel } = await opts.awaitCallback(provider.state())
  const denied = params.get('error')
  if (denied) {
    throw new Error(
      `authorization refused: ${denied}${params.get('error_description') ? ` — ${params.get('error_description')}` : ''}`,
    )
  }
  const code = params.get('code')
  if (!code) throw new Error('callback carried neither a code nor an error')
  note(hooks, 'ok', `callback accepted via ${channel} (state matched)`)

  note(hooks, 'info', '4. Token exchange (authorization_code + PKCE verifier)')
  const second = await auth(provider, {
    serverUrl,
    authorizationCode: code,
    iss: params.get('iss') ?? undefined,
    scope: hooks.vendor.scope,
    fetchFn,
  })
  if (second !== 'AUTHORIZED') throw new Error(`token exchange did not authorize (${second})`)
  const connection = provider.toConnection()
  if (!connection) throw new Error('token exchange finished without a complete connection')
  const t = connection.tokens
  note(
    hooks,
    'ok',
    `tokens sealed: type ${t.token_type}, expires_in ${t.expires_in ?? 'absent'}, refresh token ${
      t.refresh_token ? 'issued' : 'NOT issued'
    }${t.scope ? `, scope "${t.scope}"` : ''}`,
  )
  return { unauthenticated, callbackChannel: channel, connection }
}

// ─── Session: initialize → initialized → tools/list → tools/call ───

export interface SessionOutcome {
  initialized: boolean
  serverInfo: string | null
  protocolVersion: string | null
  transportSessionId: boolean
  verdict: SessionVerdict
  readableHeaders: string[]
  tools: ToolSummary[] | null
  call: { tool: string; isError: boolean; preview: string } | null
  error: string | null
}

const PREVIEW_CHARS = 2000
const MAX_TOOL_PAGES = 10

/** The probe's named read-only calls, as the list `isCallAllowed` takes. */
export function probeCallNames(vendor: ConnectorVendor): string[] {
  return vendor.probeCalls.map((c) => c.tool)
}

function previewResult(result: Awaited<ReturnType<Client['callTool']>>): string {
  const parts: string[] = []
  for (const block of result.content ?? []) {
    parts.push(block.type === 'text' ? block.text : `[${block.type}]`)
  }
  const text =
    parts.length > 0 ? parts.join('\n') : JSON.stringify(result.structuredContent ?? result)
  return text.length > PREVIEW_CHARS
    ? `${text.slice(0, PREVIEW_CHARS)}… (${text.length} chars)`
    : text
}

export async function runSession(
  hooks: ProbeHooks,
  connection: ConnectorConnection,
  pick?: ProbeCall | null,
): Promise<SessionOutcome> {
  const entries: ProbeFetchEntry[] = []
  const provider = new ProbeOAuthProvider(hooks, connection)
  const transport = new StreamableHTTPClientTransport(new URL(hooks.vendor.serverUrl), {
    authProvider: provider,
    fetch: loggingFetch(hooks, entries),
  })
  const client = new Client({ name: 'zerosignal-connectors', version: '0.0.0' })
  const out: SessionOutcome = {
    initialized: false,
    serverInfo: null,
    protocolVersion: null,
    transportSessionId: false,
    verdict: { kind: 'unknown', reason: 'not run' },
    readableHeaders: [],
    tools: null,
    call: null,
    error: null,
  }
  try {
    note(hooks, 'info', '5. Authenticated initialize → notifications/initialized')
    await client.connect(transport)
    out.initialized = true
    const info = client.getServerVersion()
    out.serverInfo = info ? `${info.name} ${info.version}` : null
    out.protocolVersion = client.getNegotiatedProtocolVersion() ?? null
    out.transportSessionId = transport.sessionId !== undefined
    note(
      hooks,
      'ok',
      `initialized: ${out.serverInfo ?? 'unnamed server'}, protocol ${out.protocolVersion ?? '?'}`,
    )

    note(hooks, 'info', '6. tools/list')
    const tools: Tool[] = []
    let cursor: string | undefined
    for (let page = 0; page < MAX_TOOL_PAGES; page++) {
      const res = await client.listTools(cursor ? { cursor } : undefined)
      tools.push(...res.tools)
      cursor = res.nextCursor
      if (!cursor) break
    }
    out.tools = tools.map(summarizeTool)
    const descChars = out.tools.reduce((n, t) => n + t.descriptionLength, 0)
    const defBytes = out.tools.reduce((n, t) => n + t.definitionBytes, 0)
    note(
      hooks,
      'ok',
      `${tools.length} tools; descriptions ${descChars} chars, full definitions ${defBytes} bytes`,
    )

    const call =
      pick ?? hooks.vendor.probeCalls.find((c) => out.tools?.some((t) => t.name === c.tool)) ?? null
    if (!call) {
      note(
        hooks,
        'warn',
        'no configured read-only probe call is listed by this server — skipping tools/call',
      )
    } else {
      const summary = out.tools.find((t) => t.name === call.tool)
      if (!summary) throw new Error(`tool ${call.tool} is not listed by this server`)
      if (!isCallAllowed(summary, probeCallNames(hooks.vendor))) {
        throw new Error(
          `refusing ${call.tool}: not marked read-only (readOnlyHint ${String(summary.readOnlyHint)})`,
        )
      }
      note(hooks, 'info', `7. tools/call ${call.tool} (read-only)`)
      const result = await client.callTool({ name: call.tool, arguments: call.args })
      out.call = {
        tool: call.tool,
        isError: result.isError === true,
        preview: previewResult(result),
      }
      note(
        hooks,
        result.isError ? 'warn' : 'ok',
        `tools/call ${call.tool} → ${result.isError ? 'tool error' : 'ok'}`,
      )
    }
  } catch (err) {
    out.error = err instanceof Error ? err.message : String(err)
    note(hooks, 'error', out.error)
  } finally {
    out.verdict = sessionVerdict(entries)
    out.readableHeaders = readableMcpHeaders(entries)
    if (out.verdict.kind === 'blocked') {
      note(
        hooks,
        'stop',
        `STOP: stateful server with an unreadable Mcp-Session-Id — ${out.verdict.step} got ${out.verdict.status ?? 'no response'} without a session id`,
      )
    }
    await client.close().catch(() => {})
  }
  return out
}

// ─── Refresh ───────────────────────────────────────────────────────

export interface RefreshOutcome {
  ok: boolean
  rotated: boolean
  expiresIn: number | null
  error: string | null
  connection: ConnectorConnection | null
}

export async function refreshConnection(
  hooks: ProbeHooks,
  connection: ConnectorConnection,
): Promise<RefreshOutcome> {
  const old = connection.tokens.refresh_token
  if (!old)
    return {
      ok: false,
      rotated: false,
      expiresIn: null,
      error: 'no refresh token was issued',
      connection: null,
    }
  const provider = new ProbeOAuthProvider(hooks, connection)
  note(hooks, 'info', 'Refresh: refresh_token grant')
  try {
    const tokens = await refreshAuthorization(connection.discovery.authorizationServerUrl, {
      metadata: connection.discovery.authorizationServerMetadata,
      clientInformation: connection.client,
      refreshToken: old,
      resource: connection.discovery.resourceMetadata?.resource,
      fetchFn: loggingFetch(hooks),
    })
    await provider.saveTokens({ ...tokens, issuer: connection.tokens.issuer })
    const rotated = tokens.refresh_token !== undefined && tokens.refresh_token !== old
    note(
      hooks,
      'ok',
      `refreshed: expires_in ${tokens.expires_in ?? 'absent'}, refresh token ${rotated ? 'rotated' : 'unchanged'}; re-sealed`,
    )
    return {
      ok: true,
      rotated,
      expiresIn: tokens.expires_in ?? null,
      error: null,
      connection: provider.toConnection(),
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    note(hooks, 'error', `refresh failed: ${message}`)
    return { ok: false, rotated: false, expiresIn: null, error: message, connection: null }
  }
}
