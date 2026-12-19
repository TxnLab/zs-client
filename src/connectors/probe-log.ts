// The probe's step log: a fetch wrapper that records what the BROWSER could
// see of every request the MCP SDK makes, plus the verdicts derived from it.
//
// It records only method, origin + path, status, and the NAMES of readable
// response headers. Never a body, never a query string, never a request
// header: the token request carries the code and the PKCE verifier, the
// refresh request carries the refresh token, and every MCP request carries the
// access token. Keeping the log structurally incapable of holding them is
// cheaper than redacting them correctly in every place they could appear.
//
// "Readable" is the whole point. The CORS response filter hides every header a
// server does not list in `Access-Control-Expose-Headers`, and that list is
// itself hidden unless it lists itself — so what JS can observe is the
// EFFECTIVE exposed set, which is the only thing that decides whether a
// browser client works. `curl` sees more and answers a different question.

export interface ProbeFetchEntry {
  at: number
  /** What this request was for, e.g. `mcp tools/list`, `token (refresh_token)`. */
  step: string
  method: string
  /** Origin + path. The query string is dropped, not redacted. */
  url: string
  status: number | null
  readableHeaders: string[]
  sessionIdReadable: boolean
  wwwAuthenticateReadable: boolean
  /** Set when fetch itself rejected — in a browser, almost always CORS. */
  error: string | null
}

type FetchLike = (url: string | URL, init?: RequestInit) => Promise<Response>

function requestUrl(input: string | URL | Request): URL {
  if (input instanceof URL) return input
  return new URL(typeof input === 'string' ? input : input.url)
}

function stripQuery(url: URL): string {
  return `${url.origin}${url.pathname}`
}

function jsonRpcMethod(body: unknown): string | null {
  if (typeof body !== 'string') return null
  try {
    const parsed: unknown = JSON.parse(body)
    const first = Array.isArray(parsed) ? parsed[0] : parsed
    if (first && typeof first === 'object' && 'method' in first) {
      return String((first as { method: unknown }).method)
    }
    if (first && typeof first === 'object' && 'redirect_uris' in first) return 'dcr'
  } catch {
    // Not JSON: fall through to "unknown".
  }
  return null
}

function grantType(body: unknown): string | null {
  if (body instanceof URLSearchParams) return body.get('grant_type')
  if (typeof body === 'string' && body.includes('grant_type=')) {
    return new URLSearchParams(body).get('grant_type')
  }
  return null
}

/**
 * Names a request by its shape, so the log reads as protocol steps rather
 * than URLs. Classifying by shape rather than by the discovered endpoints
 * keeps it correct before discovery has run, which is when it matters most.
 */
export function classifyRequest(url: URL, init: RequestInit | undefined, serverUrl: URL): string {
  const method = (init?.method ?? 'GET').toUpperCase()
  const path = url.pathname
  if (path.includes('/.well-known/oauth-protected-resource')) return 'discovery: protected resource'
  if (
    path.includes('/.well-known/oauth-authorization-server') ||
    path.includes('/.well-known/openid-configuration')
  ) {
    return 'discovery: authorization server'
  }
  const grant = grantType(init?.body)
  if (grant) return `token (${grant})`
  if (stripQuery(url) === stripQuery(serverUrl)) {
    if (method === 'GET') return 'mcp GET (server stream)'
    if (method === 'DELETE') return 'mcp DELETE (session)'
    const rpc = jsonRpcMethod(init?.body)
    return rpc ? `mcp ${rpc}` : `mcp ${method}`
  }
  if (jsonRpcMethod(init?.body) === 'dcr') return 'dcr (register)'
  return `${method} ${path}`
}

export function createLoggingFetch(
  serverUrl: string,
  onEntry: (entry: ProbeFetchEntry) => void,
  baseFetch: FetchLike = (u, i) => fetch(u, i),
): FetchLike {
  const server = new URL(serverUrl)
  return async (input, init) => {
    const url = requestUrl(input)
    const base = {
      at: Date.now(),
      step: classifyRequest(url, init, server),
      method: (init?.method ?? 'GET').toUpperCase(),
      url: stripQuery(url),
    }
    let response: Response
    try {
      response = await baseFetch(input, init)
    } catch (err) {
      onEntry({
        ...base,
        status: null,
        readableHeaders: [],
        sessionIdReadable: false,
        wwwAuthenticateReadable: false,
        // A browser gives a CORS rejection no detail beyond "Failed to fetch";
        // the step name is what locates it.
        error: `blocked (CORS or network): ${err instanceof Error ? err.message : String(err)}`,
      })
      throw err
    }
    const readableHeaders = [...response.headers.keys()].sort()
    onEntry({
      ...base,
      status: response.status,
      readableHeaders,
      sessionIdReadable: response.headers.has('mcp-session-id'),
      wwwAuthenticateReadable: response.headers.has('www-authenticate'),
      error: null,
    })
    return response
  }
}

export type SessionVerdict =
  | { kind: 'exposed' }
  | { kind: 'stateless' }
  | { kind: 'blocked'; status: number | null; step: string }
  | { kind: 'unknown'; reason: string }

const isOk = (e: ProbeFetchEntry): boolean => e.status !== null && e.status >= 200 && e.status < 300

/**
 * Is `Mcp-Session-Id` usable from a browser? Read off the MCP entries of one
 * session run, in order.
 *
 * - `exposed`: the initialize response carried a session id JS could read.
 * - `stateless`: it carried none JS could read, and the first follow-up
 *   request succeeded without one. Whether the server sent a hidden id it then
 *   did not need is unknowable from here, and irrelevant: the browser works.
 * - `blocked`: none readable, and the first follow-up was refused with 400 or
 *   404 (or never reached the server). That is a stateful server hiding its
 *   session header — the POC's stop condition, so it is its own verdict rather
 *   than a generic error further down the run.
 *
 * Only the FIRST follow-up decides. A later failure (a bad tool argument, an
 * expired token) says nothing about sessions, and letting it vote would turn
 * every downstream error into a false stop.
 */
export function sessionVerdict(entries: readonly ProbeFetchEntry[]): SessionVerdict {
  const mcp = entries.filter((e) => e.step.startsWith('mcp '))
  let initIndex = -1
  mcp.forEach((e, i) => {
    if (e.step === 'mcp initialize' && isOk(e)) initIndex = i
  })
  if (initIndex === -1) return { kind: 'unknown', reason: 'initialize never succeeded' }
  if (mcp[initIndex].sessionIdReadable) return { kind: 'exposed' }
  // The standalone GET stream is optional (a 405 is a legitimate "no stream
  // here") and DELETE is teardown, so neither is a follow-up that tests the
  // session requirement.
  const next = mcp
    .slice(initIndex + 1)
    .find((e) => e.method === 'POST' && e.step !== 'mcp initialize')
  if (!next) return { kind: 'unknown', reason: 'no request followed initialize' }
  if (isOk(next)) return { kind: 'stateless' }
  // Only the answers a Streamable HTTP server gives a request missing its
  // session — 400, or 404 for an unknown one — or no answer at all count as
  // the stop. A 401 (token revoked mid-run) or a 5xx is a different failure,
  // and calling it a hidden session would end the vendor on a false STOP.
  if (next.status === null || next.status === 400 || next.status === 404) {
    return { kind: 'blocked', status: next.status, step: next.step }
  }
  return { kind: 'unknown', reason: `${next.step} failed with ${next.status}` }
}

/** Union of header names JS could read on MCP responses — the effective expose list. */
export function readableMcpHeaders(entries: readonly ProbeFetchEntry[]): string[] {
  const names = new Set<string>()
  for (const e of entries) {
    if (e.step.startsWith('mcp ')) for (const h of e.readableHeaders) names.add(h)
  }
  return [...names].sort()
}

export function firstCorsFailure(
  entries: readonly ProbeFetchEntry[],
): { step: string; url: string } | null {
  const hit = entries.find((e) => e.error !== null)
  return hit ? { step: hit.step, url: hit.url } : null
}
