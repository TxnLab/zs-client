// Connector MCP sessions for the chat loop: one client per vendor per tab,
// opened lazily and reused. The ONLY chat-path module that imports the MCP SDK
// at runtime, and it is reached only through `import()` from chat-connectors.ts,
// so the SDK stays in its own lazy chunk.
//
// No `authProvider` on the transport, deliberately: given one, the SDK refreshes
// on a 401 by itself, which would spend a rotating refresh token outside the
// cross-tab lock (token-refresh.ts). Instead this module's fetch wrapper sets the
// bearer token, refreshes under the lock (ahead of expiry, or once on a 401) and
// retries once. Notion's MCP session lives only in this tab's memory; when it
// expires the server answers 404, and the call re-initializes once and retries.
//
// Nothing here logs. Arguments, results and tokens never leave this module
// except as the caller's return value.

import {
  Client,
  ProtocolError,
  refreshAuthorization,
  SdkError,
  SdkErrorCode,
  SdkHttpError,
  StreamableHTTPClientTransport,
  type CallToolResult,
  type StoredOAuthTokens,
  type Tool,
} from '@modelcontextprotocol/client'

import type { ChatVendorId } from './chat-allowlist.ts'
import { connectorsKey, type ConnectorsKey } from './codec-store.ts'
import {
  loadConnectorConnection,
  saveConnectorConnection,
  type ConnectorConnection,
} from './connection-store.ts'
import { parseRetryAfter, retryWaitMs, sleepUnlessAborted } from './retry-after.ts'
import { isExpiring, refreshUnderLock } from './token-refresh.ts'
import { vendorById } from './vendors.ts'

type FetchLike = (url: string | URL, init?: RequestInit) => Promise<Response>

export type RuntimeFailure =
  | 'reauthorize'
  | 'disconnected'
  | 'timeout'
  | 'network'
  | 'vendor-error'
  /** The vendor answered 429 (or its own rate-limit reason) after one retry. */
  | 'rate-limited'
  | 'aborted'

export type RuntimeResult<T> =
  | { ok: true; value: T }
  | { ok: false; failure: RuntimeFailure; retryAfterSec?: number }

export interface RuntimeDeps {
  key: () => ConnectorsKey | null
  load: (key: ConnectorsKey, vendorId: ChatVendorId) => Promise<ConnectorConnection | null>
  save: (key: ConnectorsKey, connection: ConnectorConnection) => Promise<void>
  /** The refresh_token grant against the vendor's authorization server. */
  refresh: (connection: ConnectorConnection) => Promise<StoredOAuthTokens>
  serverUrl: (vendorId: ChatVendorId) => string
  fetchImpl?: FetchLike
  locks?: LockManager | null
  now?: () => number
}

export interface CallOptions {
  signal?: AbortSignal
  timeoutMs?: number
  /** The most characters the result may run to (the turn budget's allowance).
   *  A read windows its lines to fit; other results are cut by the façade. */
  maxChars?: number
}

/** Per call, including a re-initialize. Notion's initialize alone can take 1.7 s. */
export const CONNECTOR_CALL_TIMEOUT_MS = 30_000
const MAX_TOOL_PAGES = 10

// The mutable half of a session: the working token copy, and why auth failed
// if it did (the transport's own error for a 401 says nothing about whether a
// refresh was even possible).
interface Credentials {
  connection: ConnectorConnection
  authFailure: 'reauthorize' | 'disconnected' | null
  /** The last refresh couldn't reach the authorization server: a 401 that
   *  follows is an outage, not a revoked grant, and must not read as one. */
  refreshUnreachable: boolean
  /** The last 429's Retry-After, in seconds, when the response exposed it. */
  retryAfterSec: number | null
}

interface Session {
  client: Client
  credentials: Credentials
}

// Keyed by profile as well as vendor, so a session opened under one profile's
// tokens is never reused under another's, whatever order teardown runs in.
interface SessionSlot {
  credentialId: string
  opening: Promise<Session>
}

class OpenFailure extends Error {
  constructor(
    readonly failure: RuntimeFailure,
    /** A 429 on initialize: the wait it asked for, when exposed. */
    readonly retryAfterSec: number | null = null,
  ) {
    super(failure)
  }
}

type Classified = RuntimeFailure | 'session-expired'

function classify(err: unknown, credentials: Credentials | null, signal?: AbortSignal): Classified {
  if (err instanceof OpenFailure) return err.failure
  if (credentials?.authFailure) return credentials.authFailure
  if (signal?.aborted) return 'aborted'
  if (credentials?.refreshUnreachable) return 'network'
  if (err instanceof SdkHttpError) {
    if (err.status === 401 || err.status === 403) return 'reauthorize'
    if (err.status === 404) return 'session-expired'
    if (err.status === 429) return 'rate-limited'
    return 'vendor-error'
  }
  if (err instanceof SdkError && err.code === SdkErrorCode.RequestTimeout) return 'timeout'
  if (err instanceof ProtocolError) return 'vendor-error'
  return 'network'
}

export interface ConnectorRuntime {
  listTools(vendorId: ChatVendorId, opts?: CallOptions): Promise<RuntimeResult<Tool[]>>
  callTool(
    vendorId: ChatVendorId,
    vendorTool: string,
    args: Record<string, unknown>,
    opts?: CallOptions,
  ): Promise<RuntimeResult<CallToolResult>>
  /** Close the vendor's session (disconnect, reconnect, profile change). */
  reset(vendorId: ChatVendorId): void
  resetAll(): void
}

export function createConnectorRuntime(deps: RuntimeDeps): ConnectorRuntime {
  const sessions = new Map<ChatVendorId, SessionSlot>()
  const now = deps.now ?? Date.now
  const baseFetch: FetchLike = deps.fetchImpl ?? ((url, init) => fetch(url, init))

  async function refresh(
    vendorId: ChatVendorId,
    key: ConnectorsKey,
    credentials: Credentials,
  ): Promise<boolean> {
    const outcome = await refreshUnderLock(credentials.connection.tokens.access_token, {
      credentialId: key.credentialId,
      vendorId,
      load: () => deps.load(key, vendorId),
      save: (c) => deps.save(key, c),
      refresh: deps.refresh,
      locks: deps.locks,
      now,
    })
    if (outcome.ok) {
      credentials.connection = outcome.connection
      credentials.refreshUnreachable = false
      return true
    }
    if (outcome.reason === 'network') credentials.refreshUnreachable = true
    else credentials.authFailure = outcome.reason
    return false
  }

  function authedFetch(
    vendorId: ChatVendorId,
    key: ConnectorsKey,
    credentials: Credentials,
  ): FetchLike {
    return async (url, init) => {
      credentials.refreshUnreachable = false
      credentials.retryAfterSec = null
      if (isExpiring(credentials.connection, now())) {
        const refreshed = await refresh(vendorId, key, credentials)
        // An access token already past expiry would only draw a 401; don't
        // present it once a refresh has failed.
        const expiresAt = credentials.connection.expiresAt
        if (!refreshed && expiresAt !== null && expiresAt <= now()) {
          throw new TypeError('connector token refresh failed')
        }
      }
      const send = () => {
        const headers = new Headers(init?.headers)
        headers.set('Authorization', `Bearer ${credentials.connection.tokens.access_token}`)
        return baseFetch(url, { ...init, headers })
      }
      const res = await send()
      if (res.status === 429)
        credentials.retryAfterSec = parseRetryAfter(res.headers.get('retry-after'))
      if (res.status !== 401) return res
      void res.body?.cancel()
      return (await refresh(vendorId, key, credentials)) ? send() : res
    }
  }

  async function open(vendorId: ChatVendorId, opts: CallOptions): Promise<Session> {
    const key = deps.key()
    if (!key) throw new OpenFailure('disconnected')
    let connection: ConnectorConnection | null
    try {
      connection = await deps.load(key, vendorId)
    } catch {
      throw new OpenFailure('network')
    }
    if (!connection) throw new OpenFailure('disconnected')
    const credentials: Credentials = {
      connection,
      authFailure: null,
      refreshUnreachable: false,
      retryAfterSec: null,
    }
    const transport = new StreamableHTTPClientTransport(new URL(deps.serverUrl(vendorId)), {
      fetch: authedFetch(vendorId, key, credentials),
    })
    const client = new Client({ name: 'zerosignal-connectors', version: '0.0.0' })
    try {
      // No caller's abort signal: the session is shared, and one cancelled
      // turn must not fail the open another turn is waiting on.
      await client.connect(transport, { timeout: opts.timeoutMs })
    } catch (err) {
      void client.close().catch(() => {})
      const failure = classify(err, credentials)
      throw new OpenFailure(
        failure === 'session-expired' ? 'vendor-error' : failure,
        credentials.retryAfterSec,
      )
    }
    return { client, credentials }
  }

  function session(vendorId: ChatVendorId, opts: CallOptions): Promise<Session> {
    const credentialId = deps.key()?.credentialId ?? ''
    const existing = sessions.get(vendorId)
    if (existing?.credentialId === credentialId) return existing.opening
    if (existing) reset(vendorId)
    const opening = open(vendorId, opts)
    sessions.set(vendorId, { credentialId, opening })
    opening.catch(() => resetIf(vendorId, opening))
    return opening
  }

  function reset(vendorId: ChatVendorId): void {
    const slot = sessions.get(vendorId)
    sessions.delete(vendorId)
    void slot?.opening.then((x) => x.client.close()).catch(() => {})
  }

  // Only the session a caller actually used: another caller may already have
  // replaced a failed one with a fresh session that must stay open.
  function resetIf(vendorId: ChatVendorId, opening: Promise<Session>): void {
    if (sessions.get(vendorId)?.opening === opening) reset(vendorId)
  }

  // One re-initialize on an expired session, then give up: a server that 404s
  // a fresh session too is not going to recover within this call. Likewise
  // one retry after a rate limit, after the wait the vendor asked for (or a
  // short default), and only when that wait is short: never a loop.
  async function withSession<T>(
    vendorId: ChatVendorId,
    opts: CallOptions,
    run: (client: Client) => Promise<T>,
  ): Promise<RuntimeResult<T>> {
    let reinitialized = false
    let retried = false
    for (;;) {
      let s: Session | null = null
      const opening = session(vendorId, opts)
      try {
        s = await opening
        return { ok: true, value: await run(s.client) }
      } catch (err) {
        const failure = classify(err, s?.credentials ?? null, opts.signal)
        if (failure === 'session-expired' && !reinitialized) {
          reinitialized = true
          resetIf(vendorId, opening)
          continue
        }
        if (failure === 'rate-limited') {
          // The session itself is fine: keep it.
          const retryAfterSec =
            s?.credentials.retryAfterSec ?? (err instanceof OpenFailure ? err.retryAfterSec : null)
          const wait = retried ? null : retryWaitMs(retryAfterSec)
          if (wait !== null) {
            retried = true
            try {
              await sleepUnlessAborted(wait, opts.signal)
            } catch {
              return { ok: false, failure: 'aborted' }
            }
            continue
          }
          return {
            ok: false,
            failure,
            ...(retryAfterSec !== null ? { retryAfterSec } : {}),
          }
        }
        if (failure !== 'aborted' && failure !== 'timeout') resetIf(vendorId, opening)
        return { ok: false, failure: failure === 'session-expired' ? 'vendor-error' : failure }
      }
    }
  }

  return {
    listTools: (vendorId, opts = {}) =>
      withSession(vendorId, opts, async (client) => {
        const tools: Tool[] = []
        let cursor: string | undefined
        for (let page = 0; page < MAX_TOOL_PAGES; page++) {
          const res = await client.listTools(cursor ? { cursor } : undefined, {
            signal: opts.signal,
            timeout: opts.timeoutMs,
          })
          tools.push(...res.tools)
          cursor = res.nextCursor
          if (!cursor) break
        }
        return tools
      }),
    callTool: (vendorId, vendorTool, args, opts = {}) =>
      withSession(
        vendorId,
        opts,
        (client) =>
          client.callTool(
            { name: vendorTool, arguments: args },
            { signal: opts.signal, timeout: opts.timeoutMs },
          ) as Promise<CallToolResult>,
      ),
    reset,
    resetAll: () => {
      for (const vendorId of [...sessions.keys()]) reset(vendorId)
    },
  }
}

function refreshTokens(connection: ConnectorConnection): Promise<StoredOAuthTokens> {
  const refreshToken = connection.tokens.refresh_token
  if (!refreshToken) return Promise.reject(new Error('no refresh token'))
  return refreshAuthorization(connection.discovery.authorizationServerUrl, {
    metadata: connection.discovery.authorizationServerMetadata,
    clientInformation: connection.client,
    refreshToken,
    resource: connection.discovery.resourceMetadata?.resource,
  })
}

let shared: ConnectorRuntime | null = null

export function connectorRuntime(): ConnectorRuntime {
  shared ??= createConnectorRuntime({
    key: connectorsKey,
    load: (key, vendorId) => loadConnectorConnection(key.credentialId, vendorId, key.codec),
    save: (key, connection) => saveConnectorConnection(key.credentialId, connection, key.codec),
    refresh: refreshTokens,
    serverUrl: (vendorId) => {
      const vendor = vendorById(vendorId)
      if (!vendor) throw new Error(`unknown connector vendor ${vendorId}`)
      return vendor.serverUrl
    },
  })
  return shared
}
