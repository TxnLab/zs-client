// Sign, fetch, parse. The whole S3 surface the mirror needs, over five verbs.
//
// Responses are XML. `DOMParser` handles them — no dependency, and jsdom
// implements `application/xml`, so this stays testable. Note that a malformed
// document does NOT throw: browsers and jsdom alike return a document whose
// root is `<parsererror>`, so that case has to be checked for rather than
// caught.

import { MirrorIOError, type MirrorErrorKind } from '../../backend.ts'
import {
  canonicalPath,
  canonicalQueryString,
  EMPTY_PAYLOAD_SHA256,
  sha256Hex,
  signRequest,
  type SigV4Credentials,
} from './sigv4.ts'

export interface S3MirrorConfig {
  /**
   * Base URL. For Filebase this MUST be `https://s3.filebase.io` — its
   * documented S3 endpoint. `s3.filebase.com` is a separate namespace, not a
   * different view of the same one: a bucket created on `.io` answers 404 on
   * `.com` (observed 2026-09-02), so the wrong host reads as a missing bucket.
   *
   * The IPFS hazard is a *different* fact and is **per bucket**, not per host:
   * the type is chosen at creation, and a bucket created over the S3 API is
   * always an IPFS one whichever host created it. An IPFS bucket's objects stay
   * reachable by CID from any gateway even while the bucket is private, and
   * unpinning is not a guaranteed delete — both properties this design
   * explicitly rejects, which is why the setup flow sends the user to the
   * console to create the bucket rather than creating it for them.
   */
  endpoint: string
  /** `auto` for s3.filebase.io and R2; `us-east-1` for AWS; whatever a self-hosted server signs against. */
  region: string
  bucket: string
  /** Lets one bucket host several profiles. No leading or trailing slash. */
  prefix?: string
  accessKeyId: string
  secretAccessKey: string
  sessionToken?: string
  /**
   * Path-style (`endpoint/bucket/key`) rather than virtual-host style
   * (`bucket.endpoint/key`). Default true: virtual-host style needs a
   * wildcard TLS certificate and per-bucket DNS, which a self-hosted server
   * and several compatible providers do not have.
   */
  forcePathStyle?: boolean
}

/** One object in a listing. */
export interface S3Object {
  key: string
  size: number
  /** Quotes stripped. Empty when the host omits it — see `S3Backend`. */
  etag: string
  lastModified: string
}

export interface S3Listing {
  objects: S3Object[]
  /** Directory-like prefixes, when the request passed a delimiter. */
  commonPrefixes: string[]
  /** Present when the result was truncated. */
  continuationToken?: string
}

/**
 * Map an S3 failure onto the port's vocabulary.
 *
 * The mapping is the difference between a user who can fix their problem and
 * one staring at "something went wrong", so each arm is deliberate:
 *
 * - **`blocked` is the one that matters most.** A CORS rejection is opaque to
 *   JavaScript by design — `fetch` rejects with a bare `TypeError` carrying no
 *   status, no headers and no body, indistinguishable at the language level
 *   from the network being down. CORS is *the* failure mode of this feature,
 *   so reporting it as "can't reach the bucket" sends people to check their
 *   wifi instead of their bucket policy.
 * - **`skew` is not `denied`.** SigV4 refuses a request whose timestamp is
 *   more than 15 minutes out, and a laptop resuming from sleep hits this. It
 *   answers 403, so folding it into `denied` would tell the user their keys
 *   are wrong when their clock is wrong.
 * - **429 / 503 are `locked`**, which is already the mirror's "someone else is
 *   holding this, try later" kind and routes into push's existing defer path.
 */
export function s3ErrorKind(status: number, code: string): MirrorErrorKind {
  if (code === 'RequestTimeTooSkewed') return 'skew'
  if (status === 404 || code === 'NoSuchKey' || code === 'NoSuchBucket') return 'not-found'
  if (status === 403 || status === 401) return 'denied'
  if (status === 429 || status === 503 || code === 'SlowDown') return 'locked'
  if (status === 507) return 'quota'
  if (status >= 500) return 'transient'
  return 'other'
}

/** Pull `<Code>` out of an S3 error document. Empty when the body is not one. */
export function parseErrorCode(xml: string): string {
  const match = /<Code>([^<]*)<\/Code>/.exec(xml)
  return match ? match[1] : ''
}

function parseXml(text: string): Document {
  const doc = new DOMParser().parseFromString(text, 'application/xml')
  // Malformed XML yields a `<parsererror>` document rather than throwing, in
  // both browsers and jsdom. Left unchecked it silently reads as an empty
  // listing, which the mirror would treat as "the peer has no files".
  if (doc.getElementsByTagName('parsererror').length > 0) {
    throw new MirrorIOError('other', 'MalformedXml')
  }
  return doc
}

function textOf(parent: Element, tag: string): string {
  return parent.getElementsByTagName(tag)[0]?.textContent ?? ''
}

export function parseListing(xml: string): S3Listing {
  const doc = parseXml(xml)
  const objects: S3Object[] = []
  for (const node of Array.from(doc.getElementsByTagName('Contents'))) {
    objects.push({
      key: textOf(node, 'Key'),
      size: Number(textOf(node, 'Size') || 0),
      // ETags arrive quoted, and for a multipart upload carry a `-N` suffix.
      // Both are fine as an opaque token; only the quotes are stripped, since
      // they are transport syntax rather than part of the value.
      etag: textOf(node, 'ETag').replace(/^"|"$/g, ''),
      lastModified: textOf(node, 'LastModified'),
    })
  }
  const commonPrefixes = Array.from(doc.getElementsByTagName('CommonPrefixes')).map((node) =>
    textOf(node, 'Prefix'),
  )
  const truncated = doc.getElementsByTagName('IsTruncated')[0]?.textContent === 'true'
  const next = doc.getElementsByTagName('NextContinuationToken')[0]?.textContent ?? ''
  return {
    objects,
    commonPrefixes,
    continuationToken: truncated && next ? next : undefined,
  }
}

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>

interface SendOptions {
  method: string
  /** Key segments relative to the bucket, unencoded. */
  segments: readonly string[]
  query?: readonly (readonly [string, string])[]
  body?: Uint8Array
  headers?: Record<string, string>
  /** Statuses to return rather than throw — e.g. 404 on a read. */
  tolerate?: readonly number[]
}

export class S3Client {
  private readonly base: URL
  private readonly credentials: SigV4Credentials

  constructor(
    readonly config: S3MirrorConfig,
    private readonly fetchImpl: FetchLike = (url, init) => fetch(url, init),
    private readonly now: () => Date = () => new Date(),
  ) {
    this.base = new URL(config.endpoint)
    this.credentials = {
      accessKeyId: config.accessKeyId,
      secretAccessKey: config.secretAccessKey,
      sessionToken: config.sessionToken,
    }
  }

  /** `bucket/prefix`, for status copy. */
  get label(): string {
    return this.config.prefix ? `${this.config.bucket}/${this.config.prefix}` : this.config.bucket
  }

  /**
   * Prepend the configured prefix, keeping the result SPLIT.
   *
   * The split matters: `canonicalPath` encodes each segment and preserves the
   * separators, so handing it one pre-joined string would percent-encode the
   * slashes and address a single object whose name contains them rather than
   * the path meant. Same trap as `paths.ts`'s segment arrays, one layer down.
   */
  keySegments(segments: readonly string[]): string[] {
    const prefixParts = this.config.prefix ? this.config.prefix.split('/').filter(Boolean) : []
    return [...prefixParts, ...segments]
  }

  /** The slash-joined form, for listing prefixes and status copy. */
  key(segments: readonly string[]): string {
    return this.keySegments(segments).join('/')
  }

  private target(segments: readonly string[]): { url: URL; pathSegments: string[] } {
    const pathStyle = this.config.forcePathStyle !== false
    const url = new URL(this.base.toString())
    const keyParts = segments.filter((s) => s.length > 0)
    if (pathStyle) {
      return { url, pathSegments: [this.config.bucket, ...keyParts] }
    }
    url.host = `${this.config.bucket}.${this.base.host}`
    return { url, pathSegments: keyParts }
  }

  async send(options: SendOptions): Promise<Response> {
    const { url, pathSegments } = this.target(options.segments)
    const path = canonicalPath(pathSegments)
    const body = options.body
    const signed = signRequest({
      request: {
        method: options.method,
        path,
        query: options.query,
        headers: options.headers,
        payloadSha256: body ? sha256Hex(body) : EMPTY_PAYLOAD_SHA256,
      },
      credentials: this.credentials,
      region: this.config.region,
      service: 's3',
      host: url.host,
      now: this.now(),
    })

    // The SAME function that built the signed form, deliberately — not
    // `encodeURIComponent`. The two must agree byte for byte or the server
    // recomputes a different signature and answers 403 with nothing in the
    // body, and they do NOT agree in general: `encodeURIComponent` leaves
    // `!'()*` alone where SigV4 requires them percent-encoded. Sharing one
    // function makes the agreement structural instead of a coincidence that
    // holds only for the characters we happen to send today.
    const query = canonicalQueryString(options.query)
    const href = `${url.origin}${path}${query ? `?${query}` : ''}`

    let response: Response
    try {
      response = await this.fetchImpl(href, {
        method: options.method,
        headers: signed.headers,
        // `body` is typed against the DOM's BodyInit; a Uint8Array view is a
        // valid one at runtime.
        body: body as unknown as BodyInit | undefined,
      })
    } catch (err) {
      // No status, no body, nothing to inspect. This is what a CORS rejection
      // looks like from JavaScript, and it is also what a dead network looks
      // like — but on this feature the former is overwhelmingly likelier, and
      // saying so is the difference between a user checking their bucket
      // policy and checking their router.
      throw new MirrorIOError('blocked', err instanceof Error ? err.name : 'TypeError', {
        cause: err,
      })
    }

    if (response.ok || options.tolerate?.includes(response.status)) return response

    // Read the body for the error code, tolerating a host that sends none.
    let code = ''
    try {
      code = parseErrorCode(await response.text())
    } catch {
      code = ''
    }
    throw new MirrorIOError(s3ErrorKind(response.status, code), code || `HTTP ${response.status}`)
  }

  /**
   * One page of a listing. The caller paginates — see `S3Backend.walkFiles`,
   * which is the only place that needs every page.
   */
  async listObjects(options: {
    prefix: string
    delimiter?: string
    continuationToken?: string
    maxKeys?: number
  }): Promise<S3Listing> {
    const query: [string, string][] = [
      ['list-type', '2'],
      ['prefix', options.prefix],
    ]
    if (options.delimiter) query.push(['delimiter', options.delimiter])
    if (options.continuationToken) query.push(['continuation-token', options.continuationToken])
    if (options.maxKeys !== undefined) query.push(['max-keys', String(options.maxKeys)])

    const response = await this.send({ method: 'GET', segments: [], query })
    return parseListing(await response.text())
  }

  /** Null when absent — the read paths fold "missing" into "nothing here". */
  async getObject(segments: readonly string[]): Promise<Uint8Array | null> {
    const response = await this.send({
      method: 'GET',
      segments: this.keySegments(segments),
      tolerate: [404],
    })
    if (response.status === 404) return null
    return new Uint8Array(await response.arrayBuffer())
  }

  async putObject(segments: readonly string[], body: Uint8Array): Promise<void> {
    await this.send({
      method: 'PUT',
      segments: this.keySegments(segments),
      body,
      headers: { 'content-type': 'application/octet-stream' },
    })
  }

  /** Missing is success — the goal is absence, not the act. */
  async deleteObject(segments: readonly string[]): Promise<void> {
    await this.send({
      method: 'DELETE',
      segments: this.keySegments(segments),
      tolerate: [404],
    })
  }
}
