import { describe, expect, it } from 'vitest'

import vectors from './sigv4-vectors.json'
import {
  amzDate,
  canonicalPath,
  canonicalQueryString,
  EMPTY_PAYLOAD_SHA256,
  sha256Hex,
  signRequest,
  signingKey,
  uriEncode,
} from './sigv4'

describe('mirror/s3/sigv4 — golden vectors', () => {
  it('is the schema this test expects', () => {
    // Guard the fixture's shape before the cases run, so a restructured file
    // fails as "the fixture moved" rather than as four unrelated assertions.
    expect(vectors.version).toBe(1)
    expect(vectors.cases.length).toBeGreaterThan(0)
  })

  it.each(vectors.cases.map((c) => [c.name, c] as const))(
    'reproduces AWS’s published signature for %s',
    (_name, testCase) => {
      const signed = signRequest({
        request: {
          method: testCase.method,
          path: canonicalPath(testCase.pathSegments),
          query: testCase.query as [string, string][],
          // The JSON widens each case's header set into a union of optional
          // keys; they are all plain strings at runtime.
          headers: testCase.headers as Record<string, string>,
          payloadSha256:
            testCase.payload === '' ? EMPTY_PAYLOAD_SHA256 : sha256Hex(testCase.payload),
        },
        credentials: vectors.credentials,
        region: vectors.region,
        service: vectors.service,
        host: vectors.host,
        now: new Date(vectors.now),
      })

      // Asserted separately so a failure localises. A wrong canonical request
      // and a wrong HMAC chain both end as "bad signature", and the server
      // reports neither — it answers 403 with nothing in the body.
      expect(sha256Hex(signed.canonicalRequest)).toBe(testCase.canonicalRequestSha256)
      expect(signed.signature).toBe(testCase.signature)
    },
  )
})

describe('mirror/s3/sigv4 — encoding', () => {
  it('encodes the characters encodeURIComponent leaves alone', () => {
    // `!'()*` are unreserved to encodeURIComponent and reserved to AWS. A key
    // containing one would sign one way and transmit another, and the only
    // symptom is an opaque 403.
    expect(uriEncode("!'()*", true)).toBe('%21%27%28%29%2A')
    expect(encodeURIComponent("!'()*")).toBe("!'()*")
  })

  it('leaves RFC 3986 unreserved characters alone', () => {
    expect(uriEncode('azAZ09-_.~', true)).toBe('azAZ09-_.~')
  })

  it('encodes a slash only when asked', () => {
    expect(uriEncode('a/b', false)).toBe('a/b')
    expect(uriEncode('a/b', true)).toBe('a%2Fb')
  })

  it('encodes each path segment but keeps the separators', () => {
    // Encoding the separators would address one object whose name contains
    // slashes rather than the path we meant.
    expect(canonicalPath(['zs-chats', 'devices', 'aa bb', 'head.age'])).toBe(
      '/zs-chats/devices/aa%20bb/head.age',
    )
  })

  it('encodes multi-byte characters as UTF-8 bytes', () => {
    expect(uriEncode('é', true)).toBe('%C3%A9')
  })

  it('renders an empty path as a bare slash', () => {
    expect(canonicalPath([])).toBe('/')
  })

  it('sorts query parameters by their ENCODED name, then value', () => {
    // AWS compares encoded forms, so sorting the raw strings disagrees
    // wherever encoding changes the ordering.
    expect(
      canonicalQueryString([
        ['prefix', 'J'],
        ['max-keys', '2'],
      ]),
    ).toBe('max-keys=2&prefix=J')
    expect(
      canonicalQueryString([
        ['a', 'z'],
        ['a', 'b'],
      ]),
    ).toBe('a=b&a=z')
  })

  it('sorts AFTER encoding, on a pair where the two orders disagree', () => {
    // The case above cannot tell encoded-order from raw-order: every name in
    // it encodes to itself, so both produce the same string. Most "obviously
    // equivalent" pairs share that flaw, because `%` (0x25) sorts below every
    // unreserved character — so an encoded reserved char lands first under
    // BOTH orderings whenever its raw code is also low.
    //
    // `:` (0x3A) is the counterexample: raw, it sorts AFTER `0` (0x30);
    // encoded as `%3A`, it sorts BEFORE. Sorting raw therefore yields
    // `a0=1&a%3A=2` — a different canonical request than AWS computes, whose
    // only symptom is an opaque 403.
    expect(
      canonicalQueryString([
        ['a:', '2'],
        ['a0', '1'],
      ]),
    ).toBe('a%3A=2&a0=1')
  })

  it('encodes a slash INSIDE a path segment', () => {
    // `uriEncode`'s flag is pinned above, but its call site in `canonicalPath`
    // is a separate question, and no other test passes a segment containing a
    // slash. Left unencoded, such a segment becomes a path separator and
    // addresses an entirely different object.
    expect(canonicalPath(['a/b'])).toBe('/a%2Fb')
    expect(canonicalPath(['zs-chats', 'a/b.age'])).toBe('/zs-chats/a%2Fb.age')
  })

  it('keeps a valueless parameter as name=', () => {
    // The subresource form (`?lifecycle`, `?cors`) signs with a trailing `=`.
    expect(canonicalQueryString([['lifecycle', '']])).toBe('lifecycle=')
  })
})

describe('mirror/s3/sigv4 — the signed request', () => {
  const base = {
    credentials: { accessKeyId: 'AKID', secretAccessKey: 'SECRET' },
    region: 'auto',
    service: 's3',
    host: 'bucket.s3.filebase.io',
    now: new Date('2026-08-21T12:34:56.000Z'),
  }

  it('never returns a host header, because fetch refuses to set one', () => {
    // `host` is a forbidden header name. It MUST be signed (the server checks
    // it) and MUST NOT be sent (fetch throws). The browser supplies its own,
    // byte-identical for the URL we are about to request.
    const signed = signRequest({
      ...base,
      request: { method: 'GET', path: '/k', payloadSha256: EMPTY_PAYLOAD_SHA256 },
    })
    expect(signed.headers).not.toHaveProperty('host')
    expect(signed.canonicalRequest).toContain('host:bucket.s3.filebase.io')
    expect(signed.headers.authorization).toContain('SignedHeaders=host;')
  })

  it('carries the real body hash, not UNSIGNED-PAYLOAD', () => {
    // Some S3-compatible hosts reject UNSIGNED-PAYLOAD outright. Bodies here
    // are single records, so hashing is cheap enough to always do.
    const signed = signRequest({
      ...base,
      request: { method: 'PUT', path: '/k', payloadSha256: sha256Hex('body') },
    })
    expect(signed.headers['x-amz-content-sha256']).toBe(sha256Hex('body'))
    expect(signed.headers['x-amz-content-sha256']).not.toBe('UNSIGNED-PAYLOAD')
  })

  it('scopes the credential to date, region and service', () => {
    const signed = signRequest({
      ...base,
      request: { method: 'GET', path: '/k', payloadSha256: EMPTY_PAYLOAD_SHA256 },
    })
    expect(signed.headers.authorization).toContain('Credential=AKID/20260821/auto/s3/aws4_request')
    expect(signed.headers['x-amz-date']).toBe('20260821T123456Z')
  })

  it('signs a session token when one is present, and omits it otherwise', () => {
    const withToken = signRequest({
      ...base,
      credentials: { ...base.credentials, sessionToken: 'TOKEN' },
      request: { method: 'GET', path: '/k', payloadSha256: EMPTY_PAYLOAD_SHA256 },
    })
    expect(withToken.headers['x-amz-security-token']).toBe('TOKEN')
    expect(withToken.headers.authorization).toContain('x-amz-security-token')

    const without = signRequest({
      ...base,
      request: { method: 'GET', path: '/k', payloadSha256: EMPTY_PAYLOAD_SHA256 },
    })
    expect(without.headers).not.toHaveProperty('x-amz-security-token')
  })

  it('normalises header names to lower case and collapses value whitespace', () => {
    const signed = signRequest({
      ...base,
      request: {
        method: 'GET',
        path: '/k',
        headers: { 'X-Amz-Meta-Foo': '  a   b  ' },
        payloadSha256: EMPTY_PAYLOAD_SHA256,
      },
    })
    expect(signed.canonicalRequest).toContain('x-amz-meta-foo:a b\n')
  })

  it('derives a different key per date, region and service', () => {
    // Each HMAC narrows the scope; a key shared across any of the three would
    // make a captured signature replayable outside its intended window.
    const hex = (b: Uint8Array) => Buffer.from(b).toString('hex')
    const a = hex(signingKey('SECRET', '20260821', 'auto', 's3'))
    expect(a).not.toBe(hex(signingKey('SECRET', '20260822', 'auto', 's3')))
    expect(a).not.toBe(hex(signingKey('SECRET', '20260821', 'us-east-1', 's3')))
    expect(a).not.toBe(hex(signingKey('SECRET', '20260821', 'auto', 'sqs')))
  })

  it('formats the timestamp as AWS expects', () => {
    expect(amzDate(new Date('2026-01-02T03:04:05.678Z'))).toEqual({
      amzDate: '20260102T030405Z',
      dateStamp: '20260102',
    })
  })

  it('knows the empty-payload hash', () => {
    expect(sha256Hex('')).toBe(EMPTY_PAYLOAD_SHA256)
  })
})
