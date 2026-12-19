import { describe, expect, it } from 'vitest'

import { createFakeBucket } from './fake-bucket'
import type { FetchLike } from './client'
import {
  applyProvider,
  corsPolicyJson,
  CORS_ALLOWED_METHODS,
  emptyS3Form,
  formFromConfig,
  normalizeS3Config,
  testS3Connection,
  validateS3Form,
  type S3FormValues,
  type S3ProbeStep,
} from './setup'

const BUCKET = 'test-bucket'

function form(overrides: Partial<S3FormValues> = {}): S3FormValues {
  return {
    ...emptyS3Form('other'),
    endpoint: 'https://s3.example.com',
    region: 'us-east-1',
    bucket: BUCKET,
    accessKeyId: 'AKIAEXAMPLE',
    secretAccessKey: 'secret',
    ...overrides,
  }
}

describe('mirror/s3 setup — validation', () => {
  it('accepts a complete form', () => {
    expect(validateS3Form(form())).toEqual({})
  })

  it('rejects an endpoint carrying a path', () => {
    // Pasting the bucket's own URL is the obvious mistake, and it fails
    // silently: the signer builds the path from the bucket and key alone, so
    // the pasted path is dropped and every request addresses the wrong place
    // while looking well-formed.
    const errors = validateS3Form(form({ endpoint: 'https://s3.example.com/test-bucket' }))
    expect(errors.endpoint).toBeTruthy()
    expect(validateS3Form(form({ endpoint: 'https://s3.example.com/' })).endpoint).toBeUndefined()
  })

  it('rejects an endpoint that is not a web address', () => {
    expect(validateS3Form(form({ endpoint: 'ftp://s3.example.com' })).endpoint).toBeTruthy()
    expect(validateS3Form(form({ endpoint: 'not a url' })).endpoint).toBeTruthy()
  })

  it('rejects a bucket name S3 itself would reject', () => {
    expect(validateS3Form(form({ bucket: 'Has-Capitals' })).bucket).toBeTruthy()
    expect(validateS3Form(form({ bucket: 'has spaces' })).bucket).toBeTruthy()
    expect(validateS3Form(form({ bucket: 'a/b' })).bucket).toBeTruthy()
    expect(validateS3Form(form({ bucket: 'ab' })).bucket).toBeTruthy()
    expect(validateS3Form(form({ bucket: 'ok-name.1' })).bucket).toBeUndefined()
  })

  it('pins both ends of the length range its own message promises', () => {
    // The message says "3–63 characters" and only the 3 was tested, so the
    // upper bound could be raised to anything with the suite green — and the
    // message would then be a lie the user acts on.
    expect(validateS3Form(form({ bucket: 'a'.repeat(63) })).bucket).toBeUndefined()
    expect(validateS3Form(form({ bucket: 'a'.repeat(64) })).bucket).toBeTruthy()
  })

  it('requires the region, and both halves of the key pair', () => {
    // An empty region produces a malformed SigV4 credential scope and a 403
    // that reads exactly like a wrong key — the failure this whole module
    // exists to pre-empt. Every other fixture prefills one.
    expect(validateS3Form(form({ region: '  ' })).region).toBeTruthy()
    expect(validateS3Form(form({ accessKeyId: '  ' })).accessKeyId).toBeTruthy()
    expect(validateS3Form(form({ secretAccessKey: '' })).secretAccessKey).toBeTruthy()
  })
})

describe('mirror/s3 setup — normalisation', () => {
  it('trims credentials, which is the difference between working and a 403', () => {
    // A key copied out of a dashboard routinely carries a trailing newline. It
    // is signed verbatim, and the answer is a 403 that reads exactly like a
    // wrong key — with nothing on screen to suggest whitespace.
    const config = normalizeS3Config(
      form({ accessKeyId: ' AKIAEXAMPLE\n', secretAccessKey: 'secret \n' }),
    )
    expect(config.accessKeyId).toBe('AKIAEXAMPLE')
    expect(config.secretAccessKey).toBe('secret')
  })

  it('supplies https and strips trailing slashes, however many were pasted', () => {
    expect(normalizeS3Config(form({ endpoint: 's3.example.com/' })).endpoint).toBe(
      'https://s3.example.com',
    )
    // A single-slash fixture leaves `/\/+$/` reducible to `/\/$/`, and a
    // double slash then survives into the signed URL.
    expect(normalizeS3Config(form({ endpoint: 'https://s3.example.com//' })).endpoint).toBe(
      'https://s3.example.com',
    )
  })

  it('keeps an explicit http endpoint rather than silently upgrading it', () => {
    // A local server on http is a real configuration, and rewriting it to https
    // would produce a connection failure the user cannot explain. It is warned
    // about (see providers.endpointCautions), not changed.
    expect(normalizeS3Config(form({ endpoint: 'http://localhost:9000' })).endpoint).toBe(
      'http://localhost:9000',
    )
  })

  it('reduces a prefix to its real segments', () => {
    expect(normalizeS3Config(form({ prefix: '/a//b/' })).prefix).toBe('a/b')
    expect(normalizeS3Config(form({ prefix: '' })).prefix).toBe('')
  })

  it('round-trips through formFromConfig', () => {
    const config = normalizeS3Config(form({ prefix: 'chats' }))
    expect(normalizeS3Config(formFromConfig(config, 'other'))).toEqual(config)
  })
})

describe('mirror/s3 setup — provider presets', () => {
  it('re-seeds the vendor fields and leaves the user’s typing alone', () => {
    const typed = form({ bucket: 'mine', accessKeyId: 'key', secretAccessKey: 'sec' })
    const switched = applyProvider(typed, 'filebase')
    expect(switched.endpoint).toBe('https://s3.filebase.io')
    expect(switched.region).toBe('auto')
    expect(switched.bucket).toBe('mine')
    expect(switched.accessKeyId).toBe('key')
    expect(switched.secretAccessKey).toBe('sec')
  })

  it('clears a previous vendor’s endpoint when there is no fixed one to use', () => {
    // Carrying Filebase's endpoint into a self-hosted configuration would
    // produce a form that looks filled in and points at the wrong company's
    // servers.
    const filebase = applyProvider(form(), 'filebase')
    expect(applyProvider(filebase, 'garage').endpoint).toBe('')
  })

  it('re-seeds the region on every switch, not only when it was untouched', () => {
    // Garage and SeaweedFS both have an editable region with different
    // defaults, so a switch that kept the previous value would leave a
    // Garage-shaped form signing against `us-east-1`.
    const garage = applyProvider(form(), 'garage')
    expect(garage.region).toBe('garage')
    expect(applyProvider(garage, 'seaweedfs').region).toBe('us-east-1')
  })

  it('follows the vendor’s addressing style', () => {
    expect(applyProvider(form(), 'aws').forcePathStyle).toBe(false)
    expect(applyProvider(form(), 'garage').forcePathStyle).toBe(true)
  })
})

describe('mirror/s3 setup — the connection test', () => {
  function connect(fetchImpl: FetchLike) {
    return testS3Connection(normalizeS3Config(form()), fetchImpl)
  }

  /** Fail one HTTP method, leaving the rest of the fake bucket working. */
  function failMethod(base: FetchLike, method: string, status: number, code: string): FetchLike {
    return async (url, init) => {
      if ((init.method ?? 'GET') === method) {
        return new Response(`<Error><Code>${code}</Code></Error>`, { status })
      }
      return base(url, init)
    }
  }

  it('announces each step as it starts and as it passes', async () => {
    // The report the wizard renders resolves one row at a time WHILE the probe
    // runs. The return value cannot drive that — it arrives once, at the end,
    // and every row would flip together. Order is the property: a row may not
    // go green before its own request has been made.
    const bucket = createFakeBucket(BUCKET)
    const seen: string[] = []
    await testS3Connection(normalizeS3Config(form()), bucket.fetch, (step, phase) =>
      seen.push(`${step}:${phase}`),
    )
    expect(seen).toEqual([
      'list:start',
      'list:passed',
      'write:start',
      'write:passed',
      'read:start',
      'read:passed',
      'delete:start',
      'delete:passed',
    ])
  })

  it('does not announce a step it never reached, nor pass the one that failed', async () => {
    // The absence is the whole signal. There is no `failed` phase, so a row is
    // red precisely because it started and never passed — if `write:passed`
    // were announced anyway, the failing row would render green above the
    // sentence naming it as the failure.
    const bucket = createFakeBucket(BUCKET)
    const seen: string[] = []
    const result = await testS3Connection(
      normalizeS3Config(form()),
      failMethod(bucket.fetch, 'PUT', 403, 'AccessDenied'),
      (step, phase) => seen.push(`${step}:${phase}`),
    )
    expect(result).toMatchObject({ ok: false, failedStep: 'write' })
    expect(seen).toEqual(['list:start', 'list:passed', 'write:start'])
  })

  it('starts the read step but never passes it when the bytes come back wrong', async () => {
    // ContentMismatch is the one failure that is not a thrown error, so it
    // returns on a path of its own. That path has to stay off `read:passed`
    // for the same reason as above.
    const bucket = createFakeBucket(BUCKET)
    const seen: S3ProbeStep[] = []
    const corrupting: FetchLike = async (url, init) => {
      const response = await bucket.fetch(url, init)
      if ((init.method ?? 'GET') === 'GET' && !url.includes('list-type')) {
        return new Response(new Uint8Array([9, 9, 9]), { status: 200 })
      }
      return response
    }
    const result = await testS3Connection(normalizeS3Config(form()), corrupting, (step, phase) => {
      if (phase === 'passed') seen.push(step)
    })
    expect(result).toMatchObject({ ok: false, failedStep: 'read', sourceName: 'ContentMismatch' })
    expect(seen).toEqual(['list', 'write'])
  })

  it('passes all four steps and leaves nothing behind', async () => {
    const bucket = createFakeBucket(BUCKET)
    const result = await connect(bucket.fetch)
    expect(result).toEqual({ ok: true })
    // The probe object has to be gone: it is written into the same tree the
    // mirror uses, and a leftover would accumulate one per attempt.
    expect(bucket.keys()).toEqual([])
  })

  it('keeps the probe out of the subtree peers actually read', async () => {
    // The pull pass enumerates `zs-chats/devices/<id>/` and parses everything
    // it finds there. A probe written into a device directory would be handed
    // to the record parser on some other machine.
    const bucket = createFakeBucket(BUCKET)
    await connect(bucket.fetch)
    const writes = bucket.requests().filter((line) => line.startsWith('PUT'))
    expect(writes).toHaveLength(1)
    expect(writes[0]).toContain('/zs-chats/.connection-test/')
    expect(writes[0]).not.toContain('/devices/')
  })

  it('reports a CORS refusal as blocked, at the step it happened', async () => {
    const bucket = createFakeBucket(BUCKET)
    bucket.blockCors()
    expect(await connect(bucket.fetch)).toMatchObject({
      ok: false,
      failedStep: 'list',
      kind: 'blocked',
    })
  })

  it('names listing as the failure when only listing is refused', async () => {
    // Listing is a GET on the bucket itself, which a per-object permission
    // model cannot express — the exact shape that would otherwise look healthy
    // and then pull nothing forever.
    const bucket = createFakeBucket(BUCKET)
    bucket.failWith(403, 'AccessDenied')
    expect(await connect(bucket.fetch)).toMatchObject({
      ok: false,
      failedStep: 'list',
      kind: 'denied',
    })
  })

  it('separates read-only credentials from wrong ones', async () => {
    const bucket = createFakeBucket(BUCKET)
    expect(await connect(failMethod(bucket.fetch, 'PUT', 403, 'AccessDenied'))).toMatchObject({
      ok: false,
      failedStep: 'write',
      kind: 'denied',
    })
  })

  it('separates credentials that cannot delete from ones that cannot write', async () => {
    // A key that can write but not delete makes deleting a chat impossible,
    // which is not something to discover after connecting.
    const bucket = createFakeBucket(BUCKET)
    expect(await connect(failMethod(bucket.fetch, 'DELETE', 403, 'AccessDenied'))).toMatchObject({
      ok: false,
      failedStep: 'delete',
      kind: 'denied',
    })
  })

  it('reports a skewed clock as its own thing, not as a rejected key', async () => {
    const bucket = createFakeBucket(BUCKET)
    bucket.failWith(403, 'RequestTimeTooSkewed')
    expect(await connect(bucket.fetch)).toMatchObject({ ok: false, kind: 'skew' })
  })

  it('reports a missing bucket as missing', async () => {
    const bucket = createFakeBucket(BUCKET)
    bucket.failWith(404, 'NoSuchBucket')
    expect(await connect(bucket.fetch)).toMatchObject({
      ok: false,
      failedStep: 'list',
      kind: 'not-found',
    })
  })

  it('refuses a store that does not return what was written', async () => {
    // Asserting only that "something came back" would pass here, and a store
    // that rewrites bodies corrupts every record it is handed.
    const bucket = createFakeBucket(BUCKET)
    const mangling: FetchLike = async (url, init) => {
      const response = await bucket.fetch(url, init)
      if ((init.method ?? 'GET') === 'GET' && url.includes('.connection-test')) {
        return new Response(new Uint8Array([1, 2, 3]), { status: 200 })
      }
      return response
    }
    expect(await connect(mangling)).toMatchObject({
      ok: false,
      failedStep: 'read',
      sourceName: 'ContentMismatch',
    })
    // ...and it still tidies up after itself.
    expect(bucket.keys()).toEqual([])
  })

  it('tidies up the probe when the read fails outright', async () => {
    const bucket = createFakeBucket(BUCKET)
    let reads = 0
    const failingRead: FetchLike = async (url, init) => {
      if ((init.method ?? 'GET') === 'GET' && url.includes('.connection-test')) {
        reads++
        return new Response('<Error><Code>InternalError</Code></Error>', { status: 500 })
      }
      return bucket.fetch(url, init)
    }
    expect(await connect(failingRead)).toMatchObject({ ok: false, failedStep: 'read' })
    expect(reads).toBe(1)
    expect(bucket.keys()).toEqual([])
  })
})

describe('mirror/s3 setup — the CORS policy', () => {
  // Every value here is pinned to a literal rather than to a shape. This is
  // the one artifact the user copies out of the app and pastes into their
  // provider, so a wrong field does not fail here — it fails later, in their
  // browser, as a CORS refusal the browser is not allowed to describe. The app
  // would then be telling the user their CORS rule is wrong about a rule the
  // app itself generated.
  const rule = () => JSON.parse(corsPolicyJson())[0]

  it('covers every method the client issues', () => {
    expect(rule().AllowedMethods).toEqual([...CORS_ALLOWED_METHODS])
    for (const method of ['GET', 'PUT', 'DELETE']) {
      expect(rule().AllowedMethods).toContain(method)
    }
    // Carried although nothing sends one today, so a later `HeadObject` does
    // not need every user to revisit a policy they pasted once.
    expect(rule().AllowedMethods).toContain('HEAD')
  })

  it('allows the headers every signed request carries', () => {
    // The sharpest one. Every request carries `Authorization` and `x-amz-*`,
    // so an empty AllowedHeaders blocks all of them — and the symptom is
    // indistinguishable from having no policy at all.
    expect(rule().AllowedHeaders).toEqual(['*'])
  })

  it('exposes ETag, for the response header nothing reads yet', () => {
    // Not required today: `walkFiles` reads entity tags out of the
    // ListObjectsV2 XML body, and nothing in `client.ts` touches
    // `response.headers`. It is here for the path that reads a PutObject
    // response's ETag, which would otherwise fail by reading null and
    // re-uploading every record.
    expect(rule().ExposeHeaders).toEqual(['ETag'])
  })

  it('allows every origin by default and one on request', () => {
    // The default has to be `*`: the static build is served from a
    // content-addressed host, so its origin changes with every release.
    expect(rule().AllowedOrigins).toEqual(['*'])
    expect(JSON.parse(corsPolicyJson(['https://example.com']))[0].AllowedOrigins).toEqual([
      'https://example.com',
    ])
  })

  it('caches the preflight for an hour, not for a token second', () => {
    // `toBeGreaterThan(0)` was satisfied by 1, which defeats the entire point:
    // signed requests carry `Authorization`, so every one of them preflights
    // unless the browser may cache the answer for a useful length of time.
    expect(rule().MaxAgeSeconds).toBe(3600)
  })
})
