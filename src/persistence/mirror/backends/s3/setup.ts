// Turning what a user typed into a config the backend can use, and finding out
// whether it works before anything depends on it.
//
// The connection test is the load-bearing part. Every failure mode of this
// transport — a bucket that does not exist, keys that are wrong, a clock that
// is wrong, a CORS policy that is missing — arrives as a broadly similar
// nothing-happened, and the difference between them is the difference between a
// user who can fix their setup and one who gives up. So the probe runs the four
// operations the mirror actually needs, in order, and reports WHICH one failed
// rather than a single verdict.
//
// Listing is deliberately first and is not optional. It is a GET on the bucket
// itself, which is the one operation a per-object permission or CORS model
// cannot express — a store that can read, write and delete but not enumerate
// looks healthy to any other probe and then pulls nothing, forever.

import { MirrorIOError, type MirrorErrorKind } from '../../backend.ts'
import { MIRROR_ROOT } from '../../paths.ts'
import { S3Client, type FetchLike, type S3MirrorConfig } from './client.ts'
import { providerById, type S3ProviderId } from './providers.ts'

/** What the form holds: strings, before any of it is known to be valid. */
export interface S3FormValues {
  providerId: S3ProviderId
  endpoint: string
  region: string
  bucket: string
  prefix: string
  accessKeyId: string
  secretAccessKey: string
  forcePathStyle: boolean
}

export function emptyS3Form(providerId: S3ProviderId = 'filebase'): S3FormValues {
  const provider = providerById(providerId)
  return {
    providerId,
    endpoint: provider.endpoint ?? '',
    region: provider.region,
    bucket: '',
    prefix: '',
    accessKeyId: '',
    secretAccessKey: '',
    forcePathStyle: provider.forcePathStyle,
  }
}

/** Re-seed the vendor-derived fields, leaving what the user typed alone. */
export function applyProvider(values: S3FormValues, providerId: S3ProviderId): S3FormValues {
  const provider = providerById(providerId)
  return {
    ...values,
    providerId,
    endpoint: provider.endpoint ?? '',
    region: provider.region,
    forcePathStyle: provider.forcePathStyle,
  }
}

export type S3Field =
  | 'endpoint'
  | 'region'
  | 'bucket'
  | 'prefix'
  | 'accessKeyId'
  | 'secretAccessKey'

/**
 * S3's own bucket naming rule, as the DNS-safe subset every implementation
 * agrees on. Enforced here rather than left to the server because the server's
 * answer to a malformed name is a 400 with an opaque code, arriving after the
 * user has already typed their secret key.
 */
export const BUCKET_RE = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/

export function validateS3Form(values: S3FormValues): Partial<Record<S3Field, string>> {
  const errors: Partial<Record<S3Field, string>> = {}

  const endpoint = values.endpoint.trim()
  if (!endpoint) {
    errors.endpoint = 'Required.'
  } else {
    let url: URL | null = null
    try {
      url = new URL(withScheme(endpoint))
    } catch {
      url = null
    }
    if (!url || (url.protocol !== 'https:' && url.protocol !== 'http:')) {
      errors.endpoint = 'Not a web address.'
    } else if (url.pathname !== '' && url.pathname !== '/') {
      // The signer builds the path from the bucket and key alone, so a path
      // here is silently dropped and every request addresses the wrong place.
      // Pasting the bucket's own URL is the common way to get here.
      errors.endpoint = 'Just the host — leave the bucket name out of this field.'
    }
  }

  if (!values.region.trim()) errors.region = 'Required.'

  const bucket = values.bucket.trim()
  if (!bucket) {
    errors.bucket = 'Required.'
  } else if (!BUCKET_RE.test(bucket)) {
    errors.bucket = 'Lowercase letters, numbers, dots and hyphens; 3–63 characters.'
  }

  if (values.prefix.trim().startsWith('/')) errors.prefix = 'No leading slash.'

  if (!values.accessKeyId.trim()) errors.accessKeyId = 'Required.'
  if (!values.secretAccessKey.trim()) errors.secretAccessKey = 'Required.'

  return errors
}

function withScheme(endpoint: string): string {
  return /^https?:\/\//i.test(endpoint) ? endpoint : `https://${endpoint}`
}

/**
 * Form values → config.
 *
 * Everything is trimmed, and the credentials most of all: a key pasted out of a
 * dashboard routinely carries a trailing newline, which is signed verbatim and
 * comes back as a 403 that reads exactly like a wrong key.
 */
export function normalizeS3Config(values: S3FormValues): S3MirrorConfig {
  const endpoint = withScheme(values.endpoint.trim()).replace(/\/+$/, '')
  return {
    endpoint,
    region: values.region.trim(),
    bucket: values.bucket.trim(),
    prefix: values.prefix.split('/').filter(Boolean).join('/'),
    accessKeyId: values.accessKeyId.trim(),
    secretAccessKey: values.secretAccessKey.trim(),
    forcePathStyle: values.forcePathStyle,
  }
}

/** Form values for an already-connected bucket, so it can be edited. */
export function formFromConfig(config: S3MirrorConfig, providerId: S3ProviderId): S3FormValues {
  return {
    providerId,
    endpoint: config.endpoint,
    region: config.region,
    bucket: config.bucket,
    prefix: config.prefix ?? '',
    accessKeyId: config.accessKeyId,
    secretAccessKey: config.secretAccessKey,
    forcePathStyle: config.forcePathStyle !== false,
  }
}

export type S3ProbeStep = 'list' | 'write' | 'read' | 'delete'

export interface S3ConnectionTest {
  ok: boolean
  /** The first step that failed. Absent when everything passed. */
  failedStep?: S3ProbeStep
  kind?: MirrorErrorKind
  /** The provider's own error code, when it sent one. Never a message. */
  sourceName?: string
}

/**
 * Where the probe object goes.
 *
 * Under the mirror root but OUTSIDE `devices/`, which is the only subtree the
 * pull pass enumerates — so a probe left behind by an interrupted test is
 * inert rather than something a peer tries to parse as a record.
 */
const PROBE_DIR = '.connection-test'

function probeSegments(nonce: string): string[] {
  return [MIRROR_ROOT, PROBE_DIR, nonce]
}

function randomNonce(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(8)), (b) =>
    b.toString(16).padStart(2, '0'),
  ).join('')
}

function failure(step: S3ProbeStep, err: unknown): S3ConnectionTest {
  if (err instanceof MirrorIOError) {
    return { ok: false, failedStep: step, kind: err.kind, sourceName: err.sourceName }
  }
  return {
    ok: false,
    failedStep: step,
    kind: 'other',
    sourceName: err instanceof Error ? err.name : 'Error',
  }
}

/**
 * List, write, read back, delete — the four things the mirror does, against the
 * bucket the user just described.
 *
 * The read step compares the bytes rather than merely checking that something
 * came back. A store that accepts a PUT and returns a different object on GET
 * would otherwise pass, and would then corrupt every record it was handed.
 */

/**
 * Called as each step starts and as it passes.
 *
 * The return value already says which step FAILED, which is all a report
 * rendered after the fact needs. A UI that resolves its rows one at a time
 * while the probe is still running cannot get that from the result — by the
 * time it arrives, every row would flip at once. There is no `failed` phase
 * because the result carries it: a step that started and never passed is the
 * one that failed, and a second channel saying the same thing is a second
 * thing to keep in agreement.
 */
export type S3ProbeProgress = (step: S3ProbeStep, phase: 'start' | 'passed') => void

export async function testS3Connection(
  config: S3MirrorConfig,
  fetchImpl?: FetchLike,
  onStep?: S3ProbeProgress,
): Promise<S3ConnectionTest> {
  const client = new S3Client(config, fetchImpl)
  const nonce = randomNonce()
  const segments = probeSegments(nonce)
  const payload = crypto.getRandomValues(new Uint8Array(16))

  onStep?.('list', 'start')
  try {
    await client.listObjects({ prefix: client.key([]), maxKeys: 1 })
  } catch (err) {
    return failure('list', err)
  }
  onStep?.('list', 'passed')

  onStep?.('write', 'start')
  try {
    await client.putObject(segments, payload)
  } catch (err) {
    return failure('write', err)
  }
  onStep?.('write', 'passed')

  onStep?.('read', 'start')
  let readBack: Uint8Array | null
  try {
    readBack = await client.getObject(segments)
  } catch (err) {
    await discardProbe(client, segments)
    return failure('read', err)
  }
  if (!readBack || !sameBytes(readBack, payload)) {
    await discardProbe(client, segments)
    // Not a thrown error, so it has no kind of its own: the bucket answered,
    // it just did not answer with what was written.
    return { ok: false, failedStep: 'read', kind: 'other', sourceName: 'ContentMismatch' }
  }
  onStep?.('read', 'passed')

  onStep?.('delete', 'start')
  try {
    await client.deleteObject(segments)
  } catch (err) {
    return failure('delete', err)
  }
  onStep?.('delete', 'passed')

  return { ok: true }
}

/** Best-effort tidy-up. A probe we cannot delete is not worth a second error. */
async function discardProbe(client: S3Client, segments: readonly string[]): Promise<void> {
  try {
    await client.deleteObject(segments)
  } catch {
    // Reporting this would replace the real failure with a consequence of it.
  }
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false
  return true
}

/**
 * The CORS rule a bucket needs before a browser may talk to it.
 *
 * `AllowedOrigins: ["*"]` is deliberate and is not a weakening: authorization
 * here is the signed request, no cookie is involved, and an origin restriction
 * would protect nothing that the signature does not already protect. It is also
 * required in practice — the static build is served from a content-addressed
 * host, so its origin changes with every release. `corsPolicyJson` takes an
 * origin list so a user on one fixed deployment can lock it down anyway.
 *
 * `AllowedMethods` is the set this client actually issues. `HEAD` is included
 * although nothing sends one today: it costs nothing, and a policy the user
 * pasted once should not need revisiting because a later version added a
 * `HeadObject`.
 *
 * `ExposeHeaders: ["ETag"]` is the same kind of provision and is worth being
 * precise about, because the obvious claim for it is false: `walkFiles` reads
 * every entity tag out of the `ListObjectsV2` XML body, not out of a response
 * header, so the mirror works today with this line absent. It is here for the
 * path that reads an ETag off a `PutObject` response — which would otherwise
 * fail by reading `null` and silently re-uploading every record.
 *
 * `MaxAgeSeconds` matters more than it looks: every signed request carries
 * `Authorization` and `x-amz-*` headers, so every one of them is preflighted
 * unless the browser is allowed to cache the answer.
 */
export const CORS_ALLOWED_METHODS = ['GET', 'PUT', 'DELETE', 'HEAD'] as const

export function corsPolicyJson(origins: readonly string[] = ['*']): string {
  return `${JSON.stringify(
    [
      {
        AllowedOrigins: [...origins],
        AllowedMethods: [...CORS_ALLOWED_METHODS],
        AllowedHeaders: ['*'],
        ExposeHeaders: ['ETag'],
        MaxAgeSeconds: 3600,
      },
    ],
    null,
    2,
  )}\n`
}
