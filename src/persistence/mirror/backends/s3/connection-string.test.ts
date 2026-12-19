import { describe, expect, it } from 'vitest'
import { base64urlnopad } from '@scure/base'

import {
  connectionDeepLink,
  connectionStringFromFragment,
  decodeConnectionString,
  encodeConnectionString,
} from './connection-string'
import type { S3MirrorConfig } from './client'

const CONFIG: S3MirrorConfig = {
  endpoint: 'https://s3.filebase.io',
  region: 'auto',
  bucket: 'mine',
  prefix: 'chats',
  accessKeyId: 'AKIAEXAMPLE',
  secretAccessKey: 'shhhh',
  forcePathStyle: true,
}

/** The payload as it actually rides, for assertions about what is NOT in it. */
function payloadOf(connectionString: string): Record<string, unknown> {
  const body = connectionString.slice(connectionString.indexOf(':') + 1)
  return JSON.parse(new TextDecoder().decode(base64urlnopad.decode(body)))
}

describe('mirror/s3 connection string — round trip', () => {
  it('carries every field the mirror needs, unchanged', () => {
    const decoded = decodeConnectionString(encodeConnectionString(CONFIG, 'filebase'))
    expect(decoded.ok).toBe(true)
    if (!decoded.ok) return
    expect(decoded.config).toEqual(CONFIG)
    expect(decoded.providerId).toBe('filebase')
  })

  it('carries the provider rather than guessing it from the endpoint', () => {
    // Guessing would answer `other` for a self-hosted server on an arbitrary
    // hostname — and `other` leaves the region editable, which for a vendor
    // with exactly one signing region invites a user to "correct" it and break
    // every signature.
    const decoded = decodeConnectionString(
      encodeConnectionString({ ...CONFIG, endpoint: 'https://storage.example.com' }, 'garage'),
    )
    expect(decoded.ok && decoded.providerId).toBe('garage')
  })

  it('defaults path style ON when the flag is absent, and only `false` turns it off', () => {
    // Absent means "the default", and the default is path-style everywhere but
    // AWS. Reading an absent flag as `false` would silently switch every
    // self-hosted server to virtual-host addressing, which needs a wildcard
    // certificate it does not have.
    const without = decodeConnectionString(
      encodeConnectionString({ ...CONFIG, forcePathStyle: undefined }, 'other'),
    )
    expect(without.ok && without.config.forcePathStyle).toBe(true)

    const off = decodeConnectionString(
      encodeConnectionString({ ...CONFIG, forcePathStyle: false }, 'aws'),
    )
    expect(off.ok && off.config.forcePathStyle).toBe(false)
    expect(
      payloadOf(encodeConnectionString({ ...CONFIG, forcePathStyle: false }, 'aws')).forcePathStyle,
    ).toBe(false)
    // The common case stays out of the blob entirely.
    expect(payloadOf(encodeConnectionString(CONFIG, 'filebase'))).not.toHaveProperty(
      'forcePathStyle',
    )
  })

  it('treats a missing prefix as no prefix, not as undefined', () => {
    const decoded = decodeConnectionString(
      encodeConnectionString({ ...CONFIG, prefix: undefined }, 'other'),
    )
    expect(decoded.ok && decoded.config.prefix).toBe('')
  })

  it('survives the whitespace a copy-paste adds', () => {
    const decoded = decodeConnectionString(`\n  ${encodeConnectionString(CONFIG, 'filebase')}  \n`)
    expect(decoded.ok && decoded.config.bucket).toBe('mine')
  })

  it('trims each field, not only the envelope', () => {
    // A padded field passes the presence guard and is then signed VERBATIM.
    // The result is a 403 that reads exactly like a wrong key — the same trap
    // the form's own normalisation exists to avoid, arriving by a route that
    // never touches the form.
    const padded = `zsmirror1:${base64urlnopad.encode(
      new TextEncoder().encode(
        JSON.stringify({
          ...CONFIG,
          endpoint: ' https://s3.filebase.io ',
          region: ' auto\n',
          bucket: '\tmine ',
          accessKeyId: ' AKIAEXAMPLE\n',
          secretAccessKey: 'shhhh ',
        }),
      ),
    )}`
    const decoded = decodeConnectionString(padded)
    expect(decoded.ok).toBe(true)
    if (!decoded.ok) return
    expect(decoded.config).toMatchObject({
      endpoint: 'https://s3.filebase.io',
      region: 'auto',
      bucket: 'mine',
      accessKeyId: 'AKIAEXAMPLE',
      secretAccessKey: 'shhhh',
    })
  })

  it('normalises the prefix the way the form would have', () => {
    // The one field whose two consumers diverge: the paste path runs
    // `normalizeS3Config` on submit and self-heals, while `/sync` hands the
    // decoded config straight to `connectBucket`. So a prefix of `' chats/'`
    // becomes a leading-space key namespace on the receiving device ONLY — it
    // connects, all four probe steps pass, and it syncs into an empty parallel
    // tree beside the one its peers are using, with nothing anywhere to say so.
    const padded = `zsmirror1:${base64urlnopad.encode(
      new TextEncoder().encode(JSON.stringify({ ...CONFIG, prefix: ' /chats//work/ ' })),
    )}`
    const decoded = decodeConnectionString(padded)
    expect(decoded.ok && decoded.config.prefix).toBe('chats/work')
  })

  it('never transports a session token, in either direction', () => {
    // A session token expires. Putting one in a string whose whole purpose is
    // to be scanned later hands the second device a configuration that works on
    // the day it is set up and stops without explanation afterwards.
    const encoded = encodeConnectionString({ ...CONFIG, sessionToken: 'temporary' }, 'aws')
    expect(payloadOf(encoded)).not.toHaveProperty('sessionToken')

    // And the reader rebuilds field by field, so a sender that put one in
    // anyway does not get it applied here.
    const hostile = `zsmirror1:${base64urlnopad.encode(
      new TextEncoder().encode(JSON.stringify({ ...CONFIG, sessionToken: 'temporary' })),
    )}`
    const decoded = decodeConnectionString(hostile)
    expect(decoded.ok && decoded.config.sessionToken).toBeUndefined()
  })

  it('falls back to the generic preset for a provider id it does not know', () => {
    const hostile = `zsmirror1:${base64urlnopad.encode(
      new TextEncoder().encode(JSON.stringify({ ...CONFIG, providerId: 'not-a-provider' })),
    )}`
    const decoded = decodeConnectionString(hostile)
    expect(decoded.ok && decoded.providerId).toBe('other')
  })
})

describe('mirror/s3 connection string — refusals', () => {
  it('names a string that is simply something else', () => {
    // Distinct from every other failure because the fix is different: put the
    // right thing on the clipboard, rather than get a fresh string.
    for (const junk of ['', 'hello', 'https://s3.example.com', 'zsmirror']) {
      expect(decodeConnectionString(junk)).toEqual({
        ok: false,
        reason: 'not-a-connection-string',
      })
    }
  })

  it('tells a newer format apart from a broken one', () => {
    // The user actions differ: update this app, versus copy the string again.
    // Collapsing them leaves someone re-copying a string that will never work.
    expect(decodeConnectionString('zsmirror2:anything')).toEqual({
      ok: false,
      reason: 'newer-version',
    })
    expect(decodeConnectionString('zsmirror99:anything')).toEqual({
      ok: false,
      reason: 'newer-version',
    })
    // The check is equality, not "greater than". A one-sided comparison would
    // decode a `zsmirror0:` payload as if it were this version — reading an
    // unknown format's bytes under this one's field names.
    expect(
      decodeConnectionString(
        `zsmirror0:${base64urlnopad.encode(new TextEncoder().encode(JSON.stringify(CONFIG)))}`,
      ).ok,
    ).toBe(false)
  })

  it('reports a truncated string as damaged rather than as the wrong thing', () => {
    const whole = encodeConnectionString(CONFIG, 'filebase')
    expect(decodeConnectionString(whole.slice(0, whole.length - 12))).toEqual({
      ok: false,
      reason: 'malformed',
    })
    expect(decodeConnectionString('zsmirror1:!!!not-base64!!!')).toEqual({
      ok: false,
      reason: 'malformed',
    })
    // Valid base64url of something that is not JSON.
    const notJson = base64urlnopad.encode(new TextEncoder().encode('plain text'))
    expect(decodeConnectionString(`zsmirror1:${notJson}`)).toEqual({
      ok: false,
      reason: 'malformed',
    })
  })

  it('refuses a payload missing any field the transport cannot work without', () => {
    for (const missing of ['endpoint', 'region', 'bucket', 'accessKeyId', 'secretAccessKey']) {
      const partial: Record<string, unknown> = { ...CONFIG }
      delete partial[missing]
      const encoded = `zsmirror1:${base64urlnopad.encode(
        new TextEncoder().encode(JSON.stringify(partial)),
      )}`
      expect(decodeConnectionString(encoded), missing).toEqual({ ok: false, reason: 'incomplete' })
    }
  })

  it('treats a blank field as missing, not as present', () => {
    // `''` is a string and passes a `typeof` check. It would sail through to a
    // signed request against an empty bucket name, whose 403 is
    // indistinguishable from a wrong key.
    const encoded = `zsmirror1:${base64urlnopad.encode(
      new TextEncoder().encode(JSON.stringify({ ...CONFIG, bucket: '   ' })),
    )}`
    expect(decodeConnectionString(encoded)).toEqual({ ok: false, reason: 'incomplete' })
  })

  it('calls any non-object payload damaged, not incomplete', () => {
    // `null` is the only one a bare null-check catches, and it is the least
    // likely of the three. A number or a string reaching the field checks is
    // reported as "generate a fresh one" when the real advice is "copy the
    // whole thing" — sending the user back to the wrong device.
    for (const body of ['null', '42', '"a string"', '[1,2]']) {
      const encoded = `zsmirror1:${base64urlnopad.encode(new TextEncoder().encode(body))}`
      expect(decodeConnectionString(encoded), body).toEqual({ ok: false, reason: 'malformed' })
    }
  })
})

describe('mirror/s3 connection string — the deep link', () => {
  it('puts the credential in the fragment, never the query', () => {
    // The fragment is the whole reason this is safe to hand to a phone: it is
    // not in the request line and not in a referrer, so no server on the way
    // sees it. A query string would put the bucket's secret key in an access
    // log at every hop.
    const string = encodeConnectionString(CONFIG, 'filebase')
    const link = connectionDeepLink('https://chat.example.com', string)
    const url = new URL(link)
    expect(url.pathname).toBe('/sync')
    expect(url.search).toBe('')
    // Asserted through the reader rather than as a substring: the value is
    // percent-encoded on the way in, so a byte comparison would pin the
    // encoding rather than the property that matters — that the credential is
    // recoverable from the fragment and appears nowhere else in the URL.
    expect(connectionStringFromFragment(url.hash)).toBe(string)
    expect(link.slice(0, link.indexOf('#'))).not.toContain('zsmirror')
  })

  it('round-trips through the fragment it wrote', () => {
    const string = encodeConnectionString(CONFIG, 'filebase')
    const link = connectionDeepLink('https://chat.example.com', string)
    expect(connectionStringFromFragment(new URL(link).hash)).toBe(string)
  })

  it('leaves the prefix colon literal so a link opener cannot double-escape it', () => {
    // Terminal and IDE openers run `encodeURI` over the whole URL before
    // handing it to a browser. `encodeURI` passes `:` through and escapes `%`,
    // so a `%3A` here comes back as `%253A` and decodes to the literal text
    // `zsmirror1%3A…` — which fails the prefix check and is reported as "not a
    // connection string" on a link that was perfectly good.
    //
    // Asserted on the raw fragment, not through the reader: the reader decodes
    // both forms, which is exactly why this cannot be caught by a round trip.
    const string = encodeConnectionString(CONFIG, 'filebase')
    const link = connectionDeepLink('https://chat.example.com', string)
    expect(link).toContain('#c=zsmirror1:')
    expect(link).not.toContain('%3A')

    // The double-escaping this prevents, played out.
    expect(connectionStringFromFragment(new URL(encodeURI(link)).hash)).toBe(string)
  })

  it('reads a fragment with or without its leading hash', () => {
    expect(connectionStringFromFragment('#c=zsmirror1:abc')).toBe('zsmirror1:abc')
    expect(connectionStringFromFragment('c=zsmirror1:abc')).toBe('zsmirror1:abc')
  })

  it('survives a payload outside the base64url alphabet', () => {
    // The escaping on the way in and the encoder's alphabet are two defences
    // against the same thing, and today they are redundant: nothing in a
    // `zsmirror1:` string needs escaping in a fragment, so removing EITHER
    // leaves every other test here green. Then someone switches the encoder to
    // plain base64 — or removes the "pointless" escaping — and `URLSearchParams`
    // turns a `+` in the secret key into a space, giving a 403 on the receiving
    // device that reads as a wrong key.
    //
    // A value with `+`, `/` and `=` in it is the input the two disagree on, so
    // this fails the moment either half goes.
    const awkward = 'zsmirror1:a+b/c=d&e'
    const link = connectionDeepLink('https://chat.example.com', awkward)
    expect(connectionStringFromFragment(new URL(link).hash)).toBe(awkward)
  })

  it('answers null when there is nothing to read', () => {
    // The route distinguishes "no link" from "a bad link", so an empty or
    // unrelated fragment must not decode to an empty string that then fails as
    // "damaged".
    expect(connectionStringFromFragment('')).toBeNull()
    expect(connectionStringFromFragment('#')).toBeNull()
    expect(connectionStringFromFragment('#other=1')).toBeNull()
    expect(connectionStringFromFragment('#c=')).toBeNull()
  })
})
