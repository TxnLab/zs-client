// In-memory S3, behind a fake `fetch`.
//
// The point is to exercise the REAL client and backend — signing, key
// encoding, XML parsing, pagination, error mapping — against something that
// answers the way S3 does, rather than stubbing those out. So this speaks
// HTTP and XML, and every fault it injects is one a real bucket produces.
//
// Not a `.test.ts` file, so vitest does not collect it — same convention as
// the mirror's other test helpers.

import type { FetchLike } from './client.ts'

interface StoredObject {
  body: Uint8Array
  etag: string
  lastModified: string
}

export interface FakeBucket {
  fetch: FetchLike
  /** Seed or inspect object bytes directly, bypassing HTTP. */
  put(key: string, body: string | Uint8Array): void
  get(key: string): Uint8Array | undefined
  has(key: string): boolean
  keys(): string[]
  remove(key: string): void
  /** Requests seen, most recent last: `GET /bucket/key?query`. */
  requests(): string[]
  resetRequests(): void
  /** How many list pages have been served — pagination is easy to get wrong. */
  listCalls(): number
  // Fault injection, each modelling something a real bucket does.
  /** Reject with a bare TypeError, which is all a CORS failure looks like. */
  blockCors(): void
  allowCors(): void
  /** Answer every request with this status and S3 error code. */
  failWith(status: number, code: string): void
  clearFailure(): void
  /** Serve listings this many keys at a time, forcing continuation tokens. */
  setPageSize(n: number): void
  /** Stop reporting ETags, as a host (or a CORS policy) may. */
  hideEtags(): void
}

function xmlEscape(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

function response(status: number, body: string, contentType = 'application/xml'): Response {
  return new Response(body, { status, headers: { 'content-type': contentType } })
}

export function createFakeBucket(bucket = 'test-bucket'): FakeBucket {
  const objects = new Map<string, StoredObject>()
  const seen: string[] = []
  let corsBlocked = false
  let failure: { status: number; code: string } | null = null
  let pageSize = 1000
  let etagsHidden = false
  let listCalls = 0
  let clock = 1_700_000_000_000
  let etagSeed = 0

  function store(key: string, body: Uint8Array): void {
    clock += 1000
    etagSeed++
    objects.set(key, {
      body,
      // A real ETag is the MD5 of the body; all that matters here is that it
      // moves when the bytes do and is stable when they do not.
      etag: `etag-${etagSeed}-${body.length}`,
      lastModified: new Date(clock).toISOString(),
    })
  }

  const fetchImpl: FetchLike = async (url, init) => {
    const parsed = new URL(url)
    const method = init.method ?? 'GET'
    seen.push(`${method} ${parsed.pathname}${parsed.search}`)

    if (corsBlocked) {
      // Exactly what the browser gives JavaScript on a CORS rejection: a bare
      // TypeError. No status, no headers, no body, nothing to distinguish it
      // from the network being down.
      throw new TypeError('Failed to fetch')
    }
    if (failure) {
      return response(
        failure.status,
        `<?xml version="1.0"?><Error><Code>${failure.code}</Code></Error>`,
      )
    }

    // Signing is real, so a missing Authorization header means the client
    // skipped it — worth failing loudly rather than serving the request.
    const headers = new Headers(init.headers as HeadersInit)
    if (!headers.get('authorization')?.startsWith('AWS4-HMAC-SHA256 ')) {
      return response(403, '<?xml version="1.0"?><Error><Code>AccessDenied</Code></Error>')
    }

    const path = decodeURIComponent(parsed.pathname)
    const prefixPath = `/${bucket}`
    if (!path.startsWith(prefixPath)) {
      return response(404, '<?xml version="1.0"?><Error><Code>NoSuchBucket</Code></Error>')
    }
    const key = path.slice(prefixPath.length).replace(/^\//, '')

    if (method === 'GET' && parsed.searchParams.get('list-type') === '2') {
      listCalls++
      return listing(parsed)
    }
    if (method === 'GET') {
      const found = objects.get(key)
      if (!found) {
        return response(404, '<?xml version="1.0"?><Error><Code>NoSuchKey</Code></Error>')
      }
      return new Response(found.body as unknown as BodyInit, { status: 200 })
    }
    if (method === 'PUT') {
      const body = init.body as unknown as Uint8Array | undefined
      store(key, body ? new Uint8Array(body) : new Uint8Array(0))
      return new Response(null, { status: 200 })
    }
    if (method === 'DELETE') {
      if (!objects.delete(key)) {
        return response(404, '<?xml version="1.0"?><Error><Code>NoSuchKey</Code></Error>')
      }
      return new Response(null, { status: 204 })
    }
    return response(405, '<?xml version="1.0"?><Error><Code>MethodNotAllowed</Code></Error>')
  }

  function listing(parsed: URL): Response {
    const prefix = parsed.searchParams.get('prefix') ?? ''
    const delimiter = parsed.searchParams.get('delimiter') ?? ''
    const token = parsed.searchParams.get('continuation-token')
    const maxKeys = Number(parsed.searchParams.get('max-keys') ?? pageSize)

    const matching = [...objects.keys()].filter((k) => k.startsWith(prefix)).sort()

    const contents: string[] = []
    const commonPrefixes = new Set<string>()
    const flat: string[] = []
    for (const key of matching) {
      if (delimiter) {
        const rest = key.slice(prefix.length)
        const cut = rest.indexOf(delimiter)
        if (cut >= 0) {
          commonPrefixes.add(prefix + rest.slice(0, cut + 1))
          continue
        }
      }
      flat.push(key)
    }

    const start = token ? Number(token) : 0
    const limit = Math.min(maxKeys, pageSize)
    const page = flat.slice(start, start + limit)
    const truncated = start + limit < flat.length

    for (const key of page) {
      const object = objects.get(key)!
      contents.push(
        `<Contents><Key>${xmlEscape(key)}</Key><Size>${object.body.length}</Size>` +
          (etagsHidden ? '' : `<ETag>&quot;${object.etag}&quot;</ETag>`) +
          `<LastModified>${object.lastModified}</LastModified></Contents>`,
      )
    }

    const prefixXml = [...commonPrefixes]
      .sort()
      .map((p) => `<CommonPrefixes><Prefix>${xmlEscape(p)}</Prefix></CommonPrefixes>`)
      .join('')

    return response(
      200,
      `<?xml version="1.0" encoding="UTF-8"?>` +
        `<ListBucketResult><Name>${bucket}</Name><Prefix>${xmlEscape(prefix)}</Prefix>` +
        `<IsTruncated>${truncated}</IsTruncated>` +
        (truncated ? `<NextContinuationToken>${start + limit}</NextContinuationToken>` : '') +
        contents.join('') +
        prefixXml +
        `</ListBucketResult>`,
    )
  }

  return {
    fetch: fetchImpl,
    put(key, body) {
      store(key, typeof body === 'string' ? new TextEncoder().encode(body) : body)
    },
    get: (key) => objects.get(key)?.body,
    has: (key) => objects.has(key),
    keys: () => [...objects.keys()].sort(),
    remove(key) {
      objects.delete(key)
    },
    requests: () => [...seen],
    resetRequests() {
      seen.length = 0
    },
    listCalls: () => listCalls,
    blockCors() {
      corsBlocked = true
    },
    allowCors() {
      corsBlocked = false
    },
    failWith(status, code) {
      failure = { status, code }
    },
    clearFailure() {
      failure = null
    },
    setPageSize(n) {
      pageSize = n
    },
    hideEtags() {
      etagsHidden = true
    },
  }
}
