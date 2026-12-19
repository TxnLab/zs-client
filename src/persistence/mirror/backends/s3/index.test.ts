import { beforeEach, describe, expect, it } from 'vitest'

import { MirrorIOError, type MirrorErrorKind } from '../../backend'
import { S3Backend } from './index'
import { createFakeBucket, type FakeBucket } from './fake-bucket'
import { parseListing, s3ErrorKind } from './client'
import { canonicalQueryString } from './sigv4'

let bucket: FakeBucket
let backend: S3Backend

const CONFIG = {
  endpoint: 'https://s3.filebase.io',
  region: 'auto',
  bucket: 'test-bucket',
  accessKeyId: 'AKID',
  secretAccessKey: 'SECRET',
}

beforeEach(() => {
  bucket = createFakeBucket()
  backend = new S3Backend(CONFIG, bucket.fetch, () => new Date('2026-08-21T00:00:00.000Z'))
})

async function kindOf(fn: () => Promise<unknown>): Promise<MirrorErrorKind | 'no-throw'> {
  try {
    await fn()
    return 'no-throw'
  } catch (err) {
    if (err instanceof MirrorIOError) return err.kind
    throw err
  }
}

describe('mirror/s3 — reading and writing', () => {
  it('round-trips bytes', async () => {
    const bytes = new Uint8Array([0, 1, 2, 250, 255])
    await backend.writeBinaryFile(['zs-chats', 'a.age'], bytes)
    expect(await backend.readBinaryFile(['zs-chats', 'a.age'])).toEqual(bytes)
  })

  it('round-trips text', async () => {
    await backend.writeTextFile(['zs-chats', 'manifest.json'], '{"id":"x"}')
    expect(await backend.readTextFile(['zs-chats', 'manifest.json'])).toBe('{"id":"x"}')
  })

  it('returns null for a missing object rather than throwing', async () => {
    expect(await backend.readBinaryFile(['nope.age'])).toBeNull()
    expect(await backend.readTextFile(['nope.age'])).toBeNull()
  })

  it('treats deleting a missing object as success', async () => {
    await expect(backend.removeFile(['nope.age'])).resolves.toBeUndefined()
  })

  it('deletes an object that exists', async () => {
    await backend.writeTextFile(['a.age'], 'x')
    await backend.removeFile(['a.age'])
    expect(bucket.has('a.age')).toBe(false)
  })

  it('keeps path separators as separators, not as part of one key', async () => {
    // `canonicalPath` encodes each segment; handing it a pre-joined key would
    // percent-encode the slashes and address one object whose NAME contains
    // them. The whole tree would land under a single flat key.
    await backend.writeTextFile(['zs-chats', 'devices', 'aaa', 'head.age'], 'x')
    expect(bucket.keys()).toEqual(['zs-chats/devices/aaa/head.age'])
    expect(bucket.requests().at(-1)).toContain('/test-bucket/zs-chats/devices/aaa/head.age')
  })

  it('signs every request', async () => {
    // The fake refuses anything without an AWS4-HMAC-SHA256 Authorization
    // header, so an unsigned request surfaces as `denied` rather than working.
    await backend.writeTextFile(['a.age'], 'x')
    expect(bucket.has('a.age')).toBe(true)
  })

  it('sends the query string the signature was computed over', async () => {
    // The query is built twice — once into the canonical request that is
    // signed, once onto the URL that is sent — and they must agree byte for
    // byte or the server recomputes a different signature and answers 403
    // with nothing in the body.
    //
    // They did NOT agree: the URL used `encodeURIComponent`, which leaves
    // `!'()*` alone where SigV4 requires them percent-encoded. Every value
    // the other tests pass happens to fall in the subset where the two
    // encoders coincide, so nothing noticed. A prefix containing `(` was
    // enough to break it in production and nowhere else.
    const scoped = new S3Backend(
      { ...CONFIG, prefix: "p(1)'x" },
      bucket.fetch,
      () => new Date('2026-08-21T00:00:00.000Z'),
    )
    bucket.resetRequests()

    await scoped.listSubdirectories(['zs-chats', 'devices'])

    const sent = bucket.requests().at(-1)!
    const query = sent.slice(sent.indexOf('?') + 1)
    expect(query).toBe(
      canonicalQueryString([
        ['list-type', '2'],
        ['prefix', "p(1)'x/zs-chats/devices/"],
        ['delimiter', '/'],
      ]),
    )
    expect(query).toContain('%28')
  })
})

describe('mirror/s3 — addressing style', () => {
  it('addresses virtual-host style when path style is switched off', async () => {
    // Untested entirely before this: the alternative addressing mode existed
    // and no test ever selected it. Path style is the default because
    // virtual-host style needs a wildcard certificate and per-bucket DNS,
    // which a self-hosted server usually lacks.
    const virtualHost = new S3Backend(
      { ...CONFIG, forcePathStyle: false },
      bucket.fetch,
      () => new Date('2026-08-21T00:00:00.000Z'),
    )
    bucket.resetRequests()

    // The fake serves only path-style, so this is expected to 404 — what is
    // being asserted is the URL that went out, not the answer that came back.
    await virtualHost.readBinaryFile(['a.age']).catch(() => null)

    expect(bucket.requests().at(-1)).toBe('GET /a.age')
  })
})

describe('mirror/s3 — the prefix', () => {
  beforeEach(() => {
    backend = new S3Backend(
      { ...CONFIG, prefix: 'profile-1' },
      bucket.fetch,
      () => new Date('2026-08-21T00:00:00.000Z'),
    )
  })

  it('writes under the prefix and reads back without it', async () => {
    await backend.writeTextFile(['zs-chats', 'a.age'], 'x')
    expect(bucket.keys()).toEqual(['profile-1/zs-chats/a.age'])
    expect(await backend.readTextFile(['zs-chats', 'a.age'])).toBe('x')
  })

  it('strips the prefix from walked paths', async () => {
    await backend.writeTextFile(['zs-chats', 'devices', 'aaa', 'c.age'], 'x')
    const found = await backend.walkFiles(['zs-chats', 'devices', 'aaa'])
    expect(found.map((f) => f.segments)).toEqual([['zs-chats', 'devices', 'aaa', 'c.age']])
  })

  it('ignores objects belonging to another profile in the same bucket', async () => {
    // One bucket is allowed to host several profiles, so "not under my prefix"
    // has to mean "not mine" rather than "corrupt".
    bucket.put('profile-2/zs-chats/devices/bbb/c.age', 'other')
    await backend.writeTextFile(['zs-chats', 'devices', 'aaa', 'c.age'], 'mine')
    const found = await backend.walkFiles(['zs-chats', 'devices'])
    expect(found.map((f) => f.segments.join('/'))).toEqual(['zs-chats/devices/aaa/c.age'])
  })

  it('reports bucket/prefix as the label', () => {
    expect(backend.label).toBe('test-bucket/profile-1')
  })
})

describe('mirror/s3 — walking', () => {
  it('enumerates a subtree with a revision per object', async () => {
    await backend.writeTextFile(['zs-chats', 'devices', 'aaa', 'head.age'], 'h')
    await backend.writeTextFile(['zs-chats', 'devices', 'aaa', 'conversations', '1.age'], 'c')

    const found = await backend.walkFiles(['zs-chats', 'devices', 'aaa'])
    expect(found.map((f) => f.segments.join('/')).sort()).toEqual([
      'zs-chats/devices/aaa/conversations/1.age',
      'zs-chats/devices/aaa/head.age',
    ])
    for (const file of found) expect(file.revision).toBeTruthy()
  })

  it('costs no per-file request — the listing already carries the revision', async () => {
    // The reason the port is flat functions rather than a virtual directory
    // handle. A handle-shaped port would need one request per directory AND
    // one per file; this is a single list.
    for (let i = 0; i < 10; i++) {
      await backend.writeTextFile(['zs-chats', 'devices', 'aaa', `${i}.age`], 'x')
    }
    bucket.resetRequests()

    await backend.walkFiles(['zs-chats', 'devices', 'aaa'])

    expect(bucket.requests()).toHaveLength(1)
  })

  it('follows continuation tokens to the end', async () => {
    // A truncated listing that is not followed looks exactly like a peer with
    // fewer files, and the missing records are silently never pulled.
    for (let i = 0; i < 25; i++) {
      await backend.writeTextFile(['zs-chats', 'devices', 'aaa', `f${i}.age`], 'x')
    }
    bucket.setPageSize(10)

    const found = await backend.walkFiles(['zs-chats', 'devices', 'aaa'])

    expect(found).toHaveLength(25)
  })

  it('returns nothing for a missing subtree instead of throwing', async () => {
    expect(await backend.walkFiles(['zs-chats', 'devices', 'absent'])).toEqual([])
  })

  it('moves the revision when the bytes change, and holds it when they do not', async () => {
    await backend.writeTextFile(['zs-chats', 'devices', 'aaa', 'c.age'], 'one')
    const before = (await backend.walkFiles(['zs-chats', 'devices', 'aaa']))[0].revision
    const again = (await backend.walkFiles(['zs-chats', 'devices', 'aaa']))[0].revision
    expect(again).toBe(before)

    await backend.writeTextFile(['zs-chats', 'devices', 'aaa', 'c.age'], 'two')
    expect((await backend.walkFiles(['zs-chats', 'devices', 'aaa']))[0].revision).not.toBe(before)
  })

  it('still DISTINGUISHES objects when the host omits ETag', async () => {
    // A CORS policy missing `ExposeHeaders: ETag` degrades exactly this way.
    //
    // Asserting the fallback is merely truthy is not enough, and the weaker
    // form of this test was worth nothing: a constant satisfies `toBeTruthy()`
    // while producing precisely the failure the fallback exists to prevent —
    // every object carrying the same revision, so the scan cache reads a
    // changed record as unchanged and it never syncs again. The property is
    // that two different objects get two different tokens.
    await backend.writeTextFile(['zs-chats', 'devices', 'aaa', 'a.age'], 'one')
    await backend.writeTextFile(['zs-chats', 'devices', 'aaa', 'b.age'], 'a longer body')
    bucket.hideEtags()

    const found = await backend.walkFiles(['zs-chats', 'devices', 'aaa'])

    expect(found).toHaveLength(2)
    expect(found[0].revision).toBeTruthy()
    expect(found[0].revision).not.toBe(found[1].revision)
  })

  it('still MOVES the revision on a rewrite when the host omits ETag', async () => {
    bucket.hideEtags()
    await backend.writeTextFile(['zs-chats', 'devices', 'aaa', 'c.age'], 'one')
    const before = (await backend.walkFiles(['zs-chats', 'devices', 'aaa']))[0].revision

    await backend.writeTextFile(['zs-chats', 'devices', 'aaa', 'c.age'], 'two')

    expect((await backend.walkFiles(['zs-chats', 'devices', 'aaa']))[0].revision).not.toBe(before)
  })

  it('does not bleed into a sibling prefix', async () => {
    // The trailing slash on the walk prefix. Without it, walking device `aaa`
    // also enumerates `aaab`, and the peer's records are attributed to the
    // wrong device — which the merge then treats as one device contradicting
    // itself.
    await backend.writeTextFile(['zs-chats', 'devices', 'aaa', 'c.age'], 'mine')
    await backend.writeTextFile(['zs-chats', 'devices', 'aaab', 'c.age'], 'theirs')

    const found = await backend.walkFiles(['zs-chats', 'devices', 'aaa'])

    expect(found.map((f) => f.segments.join('/'))).toEqual(['zs-chats/devices/aaa/c.age'])
  })

  it('skips zero-byte directory markers', async () => {
    // Some consoles create `folder/` objects. They are not records, and
    // parsing one as a path yields an empty record id.
    bucket.put('zs-chats/devices/aaa/conversations/', '')
    await backend.writeTextFile(['zs-chats', 'devices', 'aaa', 'conversations', '1.age'], 'c')

    const found = await backend.walkFiles(['zs-chats', 'devices', 'aaa'])

    expect(found.map((f) => f.segments.join('/'))).toEqual([
      'zs-chats/devices/aaa/conversations/1.age',
    ])
  })
})

describe('mirror/s3 — listing peer devices', () => {
  it('returns immediate child prefixes only', async () => {
    await backend.writeTextFile(['zs-chats', 'devices', 'aaa', 'head.age'], 'x')
    await backend.writeTextFile(['zs-chats', 'devices', 'bbb', 'conversations', '1.age'], 'x')

    expect((await backend.listSubdirectories(['zs-chats', 'devices'])).sort()).toEqual([
      'aaa',
      'bbb',
    ])
  })

  it('reports a missing prefix as empty rather than throwing', async () => {
    expect(await backend.listSubdirectories(['zs-chats', 'devices'])).toEqual([])
  })

  it('follows continuation tokens to the end', async () => {
    // `walkFiles` and `listSubdirectories` carry the same pagination loop, and
    // only the first was pinned — the peer-device test above writes two
    // devices, so one page always sufficed. A truncated device listing looks
    // exactly like a user with fewer devices, and every record those peers
    // wrote is silently never pulled.
    for (let i = 0; i < 25; i++) {
      await backend.writeTextFile(['zs-chats', 'devices', `dev${i}`, 'head.age'], 'x')
    }
    bucket.setPageSize(10)

    expect(await backend.listSubdirectories(['zs-chats', 'devices'])).toHaveLength(25)
  })

  it('never yields an empty device name', async () => {
    // A stray `//` in a key produces an empty leaf, which would enter the peer
    // list and then be walked as `devices//` — enumerating nothing, forever.
    bucket.put('zs-chats/devices//head.age', 'x')
    await backend.writeTextFile(['zs-chats', 'devices', 'aaa', 'head.age'], 'x')

    expect(await backend.listSubdirectories(['zs-chats', 'devices'])).toEqual(['aaa'])
  })

  it('reports no directories to tidy, because S3 has none', async () => {
    // Honest rather than convenient: claiming a removal the backend cannot
    // perform would have the caller believe it tidied something.
    expect(await backend.removeDirIfEmpty(['zs-chats', 'devices', 'aaa', 'messages', 'ab'])).toBe(
      false,
    )
  })
})

describe('mirror/s3 — error mapping', () => {
  it('reports a CORS rejection as blocked, never as offline', async () => {
    // The single most important arm. A CORS failure is opaque to JavaScript —
    // a bare TypeError with no status and no body — and CORS is THE failure
    // mode of this feature. Calling it "cannot reach the bucket" sends the
    // user to check their network instead of their bucket policy.
    bucket.blockCors()
    expect(await kindOf(() => backend.readBinaryFile(['a.age']))).toBe('blocked')
    expect(await kindOf(() => backend.writeTextFile(['a.age'], 'x'))).toBe('blocked')
  })

  it('separates clock skew from bad credentials, though both answer 403', async () => {
    // SigV4 rejects a timestamp more than 15 minutes out, and a laptop waking
    // from sleep hits it. Folding this into `denied` tells the user their keys
    // are wrong when their clock is wrong.
    bucket.failWith(403, 'RequestTimeTooSkewed')
    expect(await kindOf(() => backend.writeTextFile(['a.age'], 'x'))).toBe('skew')

    bucket.failWith(403, 'SignatureDoesNotMatch')
    expect(await kindOf(() => backend.writeTextFile(['a.age'], 'x'))).toBe('denied')
  })

  it('maps the rest of the taxonomy', async () => {
    const cases: [number, string, MirrorErrorKind][] = [
      [403, 'AccessDenied', 'denied'],
      [403, 'InvalidAccessKeyId', 'denied'],
      [404, 'NoSuchBucket', 'not-found'],
      [429, 'TooManyRequests', 'locked'],
      [503, 'SlowDown', 'locked'],
      [507, 'InsufficientStorage', 'quota'],
      [500, 'InternalError', 'transient'],
      [401, '', 'denied'],
    ]
    for (const [status, code, expected] of cases) {
      expect(s3ErrorKind(status, code), `${status} ${code}`).toBe(expected)
    }
  })

  it('lets the CODE decide when the status alone would not', async () => {
    // Every case above pairs a code with the status that already decides it,
    // so the `code ===` clauses were pure dead weight under test and could be
    // deleted unnoticed. They exist because compatible hosts are inconsistent
    // about status: MinIO and Ceph have both been seen returning SlowDown on
    // a 500, and NoSuchKey on a 200-with-error-body.
    expect(s3ErrorKind(500, 'SlowDown')).toBe('locked')
    expect(s3ErrorKind(200, 'NoSuchKey')).toBe('not-found')
    expect(s3ErrorKind(200, 'NoSuchBucket')).toBe('not-found')
  })

  it('stops paginating when the listing says it is complete', async () => {
    // `IsTruncated` is the authority, not the presence of a token. A host that
    // echoes a stale NextContinuationToken alongside IsTruncated=false would
    // otherwise loop forever, hanging the pass rather than failing it.
    const listing = parseListing(
      '<ListBucketResult><IsTruncated>false</IsTruncated>' +
        '<NextContinuationToken>stale</NextContinuationToken></ListBucketResult>',
    )
    expect(listing.continuationToken).toBeUndefined()
  })

  it('strips the quotes an ETag arrives wrapped in', async () => {
    // Transport syntax, not part of the value. Left on, they ride into every
    // revision token and the documented contract of `S3Object.etag` is false.
    const listing = parseListing(
      '<ListBucketResult><Contents><Key>k</Key><Size>1</Size>' +
        '<ETag>&quot;abc123&quot;</ETag></Contents></ListBucketResult>',
    )
    expect(listing.objects[0].etag).toBe('abc123')
  })

  it('routes throttling into the same kind push already defers on', async () => {
    // `locked` is the mirror's existing "someone is holding this, try later",
    // so a throttled bucket reuses push's defer path instead of pausing.
    bucket.failWith(503, 'SlowDown')
    expect(await kindOf(() => backend.writeTextFile(['a.age'], 'x'))).toBe('locked')
  })

  it('rejects a malformed listing instead of reading it as empty', async () => {
    // DOMParser does not throw on bad XML — it returns a <parsererror>
    // document. Unchecked, a truncated response reads as "this peer has no
    // files", which is indistinguishable from a peer that really has none.
    expect(() => parseListing('<ListBucketResult><oops')).toThrow(MirrorIOError)
  })
})

describe('mirror/s3 — reachability', () => {
  it('probes with a LIST, the operation a per-object CORS model cannot express', async () => {
    // Backblaze B2's CORS model is a fixed enum of per-object operations with
    // no list — a bucket there could read, write and delete but never
    // enumerate, which kills the entire pull path. A HEAD-based probe would
    // call that bucket healthy.
    await backend.writeTextFile(['zs-chats', 'a.age'], 'x')
    bucket.resetRequests()

    expect(await backend.isReachable()).toBe(true)

    expect(bucket.requests().at(-1)).toContain('list-type=2')
  })

  it('is unreachable when CORS blocks it, and says blocked', async () => {
    bucket.blockCors()
    expect(await backend.isReachable()).toBe(false)
    expect(await backend.unreachableReason()).toBe('blocked')
  })

  it('says denied when the credentials are refused', async () => {
    bucket.failWith(403, 'InvalidAccessKeyId')
    expect(await backend.isReachable()).toBe(false)
    expect(await backend.unreachableReason()).toBe('denied')
  })

  it('says not-found when the bucket is gone', async () => {
    bucket.failWith(404, 'NoSuchBucket')
    expect(await backend.isReachable()).toBe(false)
    expect(await backend.unreachableReason()).toBe('not-found')
  })

  it('learns the reason from a failed WRITE, not only from a probe', async () => {
    // Every other test here routes through `isReachable()`, which sets the
    // reason in its own catch — so `guard()`'s assignment, the one that makes
    // a failed push inform the status surface, was never the source of the
    // value being read. Deliberately no `isReachable()` call.
    //
    // The regression it prevents is precise: a push failing on clock skew
    // (a laptop waking from sleep) would report the seeded `blocked`, sending
    // the user to their CORS policy instead of their clock — exactly the
    // confusion the `skew` arm exists to stop.
    bucket.failWith(403, 'RequestTimeTooSkewed')

    expect(await kindOf(() => backend.writeTextFile(['a.age'], 'x'))).toBe('skew')

    expect(await backend.unreachableReason()).toBe('skew')
  })

  it('guesses blocked before anything has failed', async () => {
    // With no evidence yet, CORS is overwhelmingly the likeliest cause on this
    // backend, and it is the answer that sends the user somewhere useful.
    expect(await new S3Backend(CONFIG, bucket.fetch).unreachableReason()).toBe('blocked')
  })

  it('offers no reconnect, because credentials do not lapse', () => {
    // The UI hides the control when it is absent rather than showing a button
    // that cannot do anything.
    expect(backend.reconnect).toBeUndefined()
  })
})
