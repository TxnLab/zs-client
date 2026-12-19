// Drive v3 over plain fetch with the bearer token: no gapi client, which would
// be more Google code in this origin for three GETs.
//
// A failed response is classified from its status and Google's reason code
// only. Google's message text never leaves this module: it is vendor text, and
// only our own wording reaches the model.

export const DRIVE_API = 'https://www.googleapis.com/drive/v3'

import { parseRetryAfter, retryWaitMs, sleepUnlessAborted } from '../retry-after.ts'

export type DriveFailure =
  | 'auth'
  | 'no-access'
  | 'blocked-by-admin'
  | 'too-large'
  | 'not-downloadable'
  | 'rate-limited'
  | 'vendor'
  | 'network'
  | 'aborted'

export class DriveApiError extends Error {
  constructor(
    readonly kind: DriveFailure,
    /** A rate limit's Retry-After, in seconds, when the response exposed it. */
    readonly retryAfterSec: number | null = null,
  ) {
    super(`drive ${kind}`)
  }
}

export interface DriveMeta {
  id: string
  name: string
  mimeType: string
  modifiedTime: string | null
  size: number | null
  webViewLink: string | null
}

type FetchLike = (url: string, init?: RequestInit) => Promise<Response>

export interface DriveApiDeps {
  token: string
  fetchImpl?: FetchLike
  signal?: AbortSignal
  /** Shared by every request of one call, so a call waits out a rate limit
   *  once however many requests it makes. */
  retry?: { spent: boolean }
}

const AUTH_REASONS = new Set(['authError', 'insufficientPermissions', 'insufficientScopes'])
const ACCESS_REASONS = new Set([
  'appNotAuthorizedToFile',
  'insufficientFilePermissions',
  'notFound',
])
const DOWNLOAD_REASONS = new Set(['fileNotDownloadable', 'cannotDownloadAbusiveFile'])
// Drive's own spelling of a rate limit: a 403, not a 429.
const RATE_REASONS = new Set(['rateLimitExceeded', 'userRateLimitExceeded'])

async function reasonOf(res: Response): Promise<string | null> {
  try {
    const body = (await res.json()) as { error?: { errors?: Array<{ reason?: unknown }> } }
    const reason = body?.error?.errors?.[0]?.reason
    return typeof reason === 'string' ? reason : null
  } catch {
    return null
  }
}

export async function classify(res: Response): Promise<DriveFailure> {
  if (res.status === 401) return 'auth'
  if (res.status === 404) return 'no-access'
  if (res.status === 429) return 'rate-limited'
  if (res.status >= 500) return 'vendor'
  const reason = await reasonOf(res)
  if (res.status === 403 && reason) {
    if (RATE_REASONS.has(reason)) return 'rate-limited'
    if (AUTH_REASONS.has(reason)) return 'auth'
    if (ACCESS_REASONS.has(reason)) return 'no-access'
    if (reason === 'domainPolicy') return 'blocked-by-admin'
    if (reason === 'exportSizeLimitExceeded') return 'too-large'
    if (DOWNLOAD_REASONS.has(reason)) return 'not-downloadable'
  }
  return 'vendor'
}

function isAbort(err: unknown, signal?: AbortSignal): boolean {
  return signal?.aborted === true || (err instanceof DOMException && err.name === 'AbortError')
}

async function get(deps: DriveApiDeps, url: string): Promise<Response> {
  const fetchImpl = deps.fetchImpl ?? ((u, i) => fetch(u, i))
  // One retry after a rate limit, after a short wait; never a loop, and once
  // per call when the call shares its retry.
  const retry = deps.retry ?? { spent: false }
  for (;;) {
    let res: Response
    try {
      res = await fetchImpl(url, {
        headers: { Authorization: `Bearer ${deps.token}` },
        signal: deps.signal,
        // Drive doesn't need our page's URL, and a picked file's id is all it gets.
        referrerPolicy: 'no-referrer',
        // Drive bodies must never land in the browser's HTTP cache in plaintext.
        cache: 'no-store',
      })
    } catch (err) {
      throw new DriveApiError(isAbort(err, deps.signal) ? 'aborted' : 'network')
    }
    if (res.ok) return res
    const kind = await classify(res)
    if (kind !== 'rate-limited') throw new DriveApiError(kind)
    const retryAfterSec = parseRetryAfter(res.headers.get('retry-after'))
    const wait = retry.spent ? null : retryWaitMs(retryAfterSec)
    if (wait === null) throw new DriveApiError(kind, retryAfterSec)
    retry.spent = true
    try {
      await sleepUnlessAborted(wait, deps.signal)
    } catch {
      throw new DriveApiError('aborted')
    }
  }
}

const META_FIELDS = 'id,name,mimeType,modifiedTime,size,webViewLink'

export async function getMeta(deps: DriveApiDeps, id: string): Promise<DriveMeta> {
  const res = await get(
    deps,
    `${DRIVE_API}/files/${encodeURIComponent(id)}?fields=${META_FIELDS}&supportsAllDrives=true`,
  )
  let body: Record<string, unknown>
  try {
    body = (await res.json()) as Record<string, unknown>
  } catch {
    throw new DriveApiError('vendor')
  }
  const str = (v: unknown) => (typeof v === 'string' && v !== '' ? v : null)
  const size = Number(body.size)
  if (typeof body.id !== 'string' || typeof body.mimeType !== 'string') {
    throw new DriveApiError('vendor')
  }
  return {
    id: body.id,
    name: str(body.name) ?? body.id,
    mimeType: body.mimeType,
    modifiedTime: str(body.modifiedTime),
    size: body.size !== undefined && Number.isFinite(size) ? size : null,
    webViewLink: str(body.webViewLink),
  }
}

/** The signed-in Drive user's opaque id: which Google account a token is for. */
export async function getPermissionId(deps: DriveApiDeps): Promise<string> {
  const res = await get(deps, `${DRIVE_API}/about?fields=user(permissionId)`)
  let body: { user?: { permissionId?: unknown } }
  try {
    body = (await res.json()) as typeof body
  } catch {
    throw new DriveApiError('vendor')
  }
  const id = body?.user?.permissionId
  if (typeof id !== 'string' || id === '') throw new DriveApiError('vendor')
  return id
}

/** Reads a body, refusing it once it passes `maxBytes`, whatever its headers said. */
async function cappedBlob(res: Response, maxBytes: number, type: string): Promise<Blob> {
  const declared = Number(res.headers.get('content-length'))
  if (Number.isFinite(declared) && declared > maxBytes) {
    void res.body?.cancel()
    throw new DriveApiError('too-large')
  }
  if (!res.body) return new Blob([await res.arrayBuffer()], { type })
  const reader = res.body.getReader()
  const parts: Uint8Array[] = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.byteLength
    if (total > maxBytes) {
      void reader.cancel()
      throw new DriveApiError('too-large')
    }
    parts.push(value)
  }
  return new Blob(parts as BlobPart[], { type })
}

/** A Google Doc, Sheet or Slides deck as `mime` (Drive caps exports at 10 MB). */
export async function exportFile(
  deps: DriveApiDeps,
  id: string,
  mime: string,
  maxBytes: number,
): Promise<Blob> {
  const res = await get(
    deps,
    `${DRIVE_API}/files/${encodeURIComponent(id)}/export?mimeType=${encodeURIComponent(mime)}`,
  )
  return cappedBlob(res, maxBytes, mime)
}

/** A stored (non-Google) file's bytes. */
export async function downloadFile(
  deps: DriveApiDeps,
  id: string,
  mime: string,
  maxBytes: number,
): Promise<Blob> {
  const res = await get(
    deps,
    `${DRIVE_API}/files/${encodeURIComponent(id)}?alt=media&supportsAllDrives=true`,
  )
  return cappedBlob(res, maxBytes, mime)
}
