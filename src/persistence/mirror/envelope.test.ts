import { base64 } from '@scure/base'
import { describe, expect, it } from 'vitest'

import { deriveAgeIdentityFromRootKey } from '../../auth/age-identity'
import { createAgeCodec } from '../age-codec'
import { conversationAAD } from '../codec'
import { formatStamp } from './clock'
import { HEAD_AAD_ID, mirrorAAD, openEnvelope, sealEnvelope } from './envelope'
import {
  MIRROR_FORMAT,
  MirrorEnvelopeError,
  MirrorVersionError,
  type ConversationEnvelope,
  type MessageEnvelope,
} from './types'

// Stands in for the SharedWorker-held PRF-derived secret, exactly as
// age-codec.test.ts does. The mirror never touches a rootKey itself.
const ROOT_KEY = new Uint8Array(Array.from({ length: 32 }, (_, i) => (i * 7 + 0x11) & 0xff))
const OTHER_ROOT_KEY = new Uint8Array(Array.from({ length: 32 }, (_, i) => (i * 13 + 0x55) & 0xff))

const DEV_A = 'aaaa1111'
const DEV_B = 'bbbb2222'
const S = formatStamp({ ms: 1000, counter: 0 }, DEV_A)

async function mirrorCodec(rootKey = ROOT_KEY) {
  return createAgeCodec(deriveAgeIdentityFromRootKey(rootKey, 'dek.mirror'))
}

function convEnvelope(deviceId = DEV_A): ConversationEnvelope {
  return {
    f: MIRROR_FORMAT,
    v: 1,
    kind: 'conv',
    deviceId,
    stamps: { title: S, pinnedAt: S, systemPrompt: S, body: S },
    record: {
      id: 'conv-1',
      createdAt: '2026-08-01T00:00:00.000Z',
      updatedAt: '2026-08-02T00:00:00.000Z',
      dirty: false,
      encrypted: 'inner-age-ciphertext',
    },
  }
}

describe('mirror/envelope — round-trip', () => {
  it('round-trips a conversation envelope', async () => {
    const codec = await mirrorCodec()
    const env = convEnvelope()
    const sealed = await sealEnvelope(codec, env)
    const opened = await openEnvelope(codec, sealed, {
      deviceId: DEV_A,
      kind: 'conv',
      recordId: 'conv-1',
    })
    expect(opened).toEqual(env)
  })

  it('carries the inner ciphertext verbatim so the fast path never decrypts it', async () => {
    // The property `history-backup.ts` also relies on: the record's own AGE
    // blob rides through untouched, so a device that already has the
    // `dek.content` key decrypts it with no re-encryption anywhere.
    const codec = await mirrorCodec()
    const env = convEnvelope()
    const opened = await openEnvelope(codec, await sealEnvelope(codec, env), {
      deviceId: DEV_A,
      kind: 'conv',
      recordId: 'conv-1',
    })
    expect(opened.kind === 'conv' && opened.record.encrypted).toBe('inner-age-ciphertext')
  })

  it('seals to raw AGE bytes, not base64 text', async () => {
    // A filesystem stores bytes. Writing base64 text instead would inflate
    // every record on disk by a third — and those bytes are then
    // multiplied by the sync provider: a local copy, a cloud copy, version
    // history, and a replica on every other machine.
    const codec = await mirrorCodec()
    const sealed = await sealEnvelope(codec, convEnvelope())

    // `ArrayBuffer.isView`, not `toBeInstanceOf`: the bytes come straight
    // from the codec now, and a typed array can be cross-realm under jsdom.
    expect(ArrayBuffer.isView(sealed)).toBe(true)
    // AGE files start with this literal header, which is the clearest
    // possible evidence the payload is the ciphertext itself.
    expect(new TextDecoder().decode(sealed.slice(0, 15))).toBe('age-encryption.')

    const asBase64 = base64.encode(
      await codec.encrypt(JSON.stringify(convEnvelope()), mirrorAAD(DEV_A, 'conv', 'conv-1')),
    )
    expect(sealed.length).toBeLessThan(asBase64.length)
    // Base64 costs 4 bytes per 3; anything close to parity means it slipped back.
    expect(sealed.length / asBase64.length).toBeLessThan(0.8)
  })

  it('round-trips a bigint operatorId without narrowing it', async () => {
    // `MessageRecord.model.operatorId` is a uint64. Coercing it to a JS
    // number would corrupt ids above 2^53 silently, so it is tagged.
    const codec = await mirrorCodec()
    const operatorId = 18_446_744_073_709_551_557n
    const env: MessageEnvelope = {
      f: MIRROR_FORMAT,
      v: 1,
      kind: 'msg',
      deviceId: DEV_A,
      stamps: { body: S },
      record: {
        id: 'msg-1',
        conversationId: 'conv-1',
        role: 'assistant',
        createdAt: '2026-08-01T00:00:00.000Z',
        terminalReason: 'completed-clean',
        dirty: false,
        encrypted: 'ct',
        model: { operatorId, modelId: 'gpt-x' },
      },
    }
    const opened = await openEnvelope(codec, await sealEnvelope(codec, env), {
      deviceId: DEV_A,
      kind: 'msg',
      recordId: 'msg-1',
    })
    expect(opened.kind === 'msg' && opened.record.model?.operatorId).toBe(operatorId)
  })

  // The AAD string is a cross-device contract: every peer's existing files
  // were sealed under exactly this text, and the seal/open pair here would
  // stay self-consistent through any drift. Pinned as literal bytes.
  it('binds the v1 AAD text every peer\u2019s existing files were sealed under', async () => {
    const text = (aad: Uint8Array) => new TextDecoder().decode(aad)
    expect(text(mirrorAAD(DEV_A, 'conv', 'conv-1'))).toBe(`mirror:v1:${DEV_A}:conv:conv-1`)
    expect(text(mirrorAAD(DEV_A, 'msg', 'msg-1'))).toBe(`mirror:v1:${DEV_A}:msg:msg-1`)
    expect(text(mirrorAAD(DEV_A, 'tomb', 'conv-9'))).toBe(`mirror:v1:${DEV_A}:tomb:conv-9`)
    expect(text(mirrorAAD(DEV_A, 'head', HEAD_AAD_ID))).toBe(`mirror:v1:${DEV_A}:head:#head`)

    // ...and sealEnvelope actually hands that text to the codec.
    const seen: string[] = []
    const real = await mirrorCodec()
    const recording = {
      encrypt: (p: string, aad: Uint8Array) => (seen.push(text(aad)), real.encrypt(p, aad)),
      decrypt: real.decrypt,
    }
    await sealEnvelope(recording, convEnvelope())
    await sealEnvelope(recording, { f: MIRROR_FORMAT, v: 1, kind: 'head', deviceId: DEV_A, seq: 1 })
    expect(seen).toEqual([`mirror:v1:${DEV_A}:conv:conv-1`, `mirror:v1:${DEV_A}:head:#head`])
  })

  it('round-trips a tombstone and a head', async () => {
    const codec = await mirrorCodec()
    const tomb = {
      f: MIRROR_FORMAT,
      v: 1,
      kind: 'tomb',
      deviceId: DEV_A,
      stamp: S,
      target: { kind: 'conv', id: 'conv-9', at: '2026-08-01T00:00:00.000Z' },
    } as const
    const openedTomb = await openEnvelope(codec, await sealEnvelope(codec, tomb), {
      deviceId: DEV_A,
      kind: 'tomb',
      recordId: 'conv-9',
    })
    expect(openedTomb).toEqual(tomb)

    const head = { f: MIRROR_FORMAT, v: 1, kind: 'head', deviceId: DEV_A, seq: 7 } as const
    const openedHead = await openEnvelope(codec, await sealEnvelope(codec, head), {
      deviceId: DEV_A,
      kind: 'head',
      recordId: '#head',
    })
    expect(openedHead).toEqual(head)
  })
})

describe('mirror/envelope — AAD binding', () => {
  it('is domain-separated from the at-rest codec', async () => {
    // A folder blob must never be substitutable into an IDB record slot, or
    // vice versa, even though both are AGE under keys from the same rootKey.
    expect(new TextDecoder().decode(mirrorAAD(DEV_A, 'conv', 'conv-1'))).not.toBe(
      new TextDecoder().decode(conversationAAD('conv-1')),
    )
  })

  it('binds all three of deviceId, kind and record id — each on its own', () => {
    // The rejection tests below pass on the CONJUNCTION of the AAD and the
    // post-decrypt plaintext cross-checks, so removing either mechanism still
    // leaves them green. These assertions pin the AAD function itself, so
    // dropping a component from it fails here even while the plaintext checks
    // still catch the same file.
    const decode = (aad: Uint8Array) => new TextDecoder().decode(aad)
    const base = decode(mirrorAAD(DEV_A, 'conv', 'conv-1'))

    expect(decode(mirrorAAD(DEV_B, 'conv', 'conv-1'))).not.toBe(base)
    expect(decode(mirrorAAD(DEV_A, 'msg', 'conv-1'))).not.toBe(base)
    expect(decode(mirrorAAD(DEV_A, 'conv', 'conv-2'))).not.toBe(base)
    // Components must not be able to bleed into one another, or a crafted
    // id could impersonate a different (device, kind) pair.
    expect(decode(mirrorAAD('a', 'conv', 'b:conv-1'))).not.toBe(
      decode(mirrorAAD('a:conv', 'conv', 'b:conv-1')),
    )
  })

  it('refuses a blob sealed for a different record id', async () => {
    const codec = await mirrorCodec()
    const sealed = await sealEnvelope(codec, convEnvelope())
    await expect(
      openEnvelope(codec, sealed, { deviceId: DEV_A, kind: 'conv', recordId: 'conv-OTHER' }),
    ).rejects.toThrow()
  })

  // The comment above the decrypt promises an AEAD failure propagates AS-IS —
  // not dressed up as a malformed envelope, which would claim to know which of
  // wrong key / wrong AAD / torn bytes it was.
  it('propagates an AEAD failure as-is, not as an envelope error', async () => {
    const codec = await mirrorCodec()
    const sealed = await sealEnvelope(codec, convEnvelope())
    const err: unknown = await openEnvelope(codec, sealed, {
      deviceId: DEV_A,
      kind: 'conv',
      recordId: 'other',
    }).then(
      () => undefined,
      (e: unknown) => e,
    )
    expect(err).toBeInstanceOf(Error)
    expect(err).not.toBeInstanceOf(MirrorEnvelopeError)
    expect(err).not.toBeInstanceOf(MirrorVersionError)
  })

  it("refuses a file relocated into another device's subtree", async () => {
    // This is what makes one-writer-per-file checkable rather than merely
    // intended: the declared writer must match where the file was found.
    const codec = await mirrorCodec()
    const sealed = await sealEnvelope(codec, convEnvelope(DEV_A))
    await expect(
      openEnvelope(codec, sealed, { deviceId: DEV_B, kind: 'conv', recordId: 'conv-1' }),
    ).rejects.toThrow()
  })

  it('refuses a blob sealed for a different kind', async () => {
    const codec = await mirrorCodec()
    const sealed = await sealEnvelope(codec, convEnvelope())
    await expect(
      openEnvelope(codec, sealed, { deviceId: DEV_A, kind: 'tomb', recordId: 'conv-1' }),
    ).rejects.toThrow()
  })

  it("refuses another profile's file, which is what lets two accounts share one folder", async () => {
    const mine = await mirrorCodec()
    const theirs = await mirrorCodec(OTHER_ROOT_KEY)
    const sealed = await sealEnvelope(theirs, convEnvelope())
    await expect(
      openEnvelope(mine, sealed, { deviceId: DEV_A, kind: 'conv', recordId: 'conv-1' }),
    ).rejects.toThrow()
  })
})

describe('mirror/envelope — validation', () => {
  /** Seals an arbitrary payload to the same raw bytes `sealEnvelope` produces. */
  async function sealRaw(codec: Awaited<ReturnType<typeof mirrorCodec>>, obj: unknown) {
    return codec.encrypt(JSON.stringify(obj), mirrorAAD(DEV_A, 'conv', 'conv-1'))
  }
  const expected = { deviceId: DEV_A, kind: 'conv', recordId: 'conv-1' } as const

  it('reports an unknown format version distinctly, so the file can be left alone', async () => {
    // A v2 envelope from a newer client must never be treated as corrupt —
    // the caller neither applies nor collects it, so an older client sharing
    // the folder cannot destroy what it fails to understand.
    const codec = await mirrorCodec()
    const sealed = await sealRaw(codec, { ...convEnvelope(), v: 2 })
    await expect(openEnvelope(codec, sealed, expected)).rejects.toBeInstanceOf(MirrorVersionError)
  })

  it('rejects a foreign JSON payload', async () => {
    const codec = await mirrorCodec()
    const sealed = await sealRaw(codec, { hello: 'world' })
    await expect(openEnvelope(codec, sealed, expected)).rejects.toBeInstanceOf(MirrorEnvelopeError)
  })

  it('rejects a record missing its id or ciphertext', async () => {
    const codec = await mirrorCodec()
    const noId = await sealRaw(codec, {
      ...convEnvelope(),
      record: { createdAt: 'x', updatedAt: 'x', dirty: false, encrypted: 'ct' },
    })
    await expect(openEnvelope(codec, noId, expected)).rejects.toBeInstanceOf(MirrorEnvelopeError)
  })

  it('rejects an envelope missing a register stamp', async () => {
    const codec = await mirrorCodec()
    const env = convEnvelope()
    const sealed = await sealRaw(codec, {
      ...env,
      stamps: { title: S, pinnedAt: S, body: S },
    })
    await expect(openEnvelope(codec, sealed, expected)).rejects.toBeInstanceOf(MirrorEnvelopeError)
  })

  it('rejects an envelope whose inner id disagrees with its filename', async () => {
    const codec = await mirrorCodec()
    const env = convEnvelope()
    const sealed = await sealRaw(codec, {
      ...env,
      record: { ...env.record, id: 'conv-SOMETHING-ELSE' },
    })
    await expect(openEnvelope(codec, sealed, expected)).rejects.toBeInstanceOf(MirrorEnvelopeError)
  })
})

// The envelope is one of the external formats held FIXED at base64 through the
// at-rest bytes migration. That is what keeps MIRROR_VERSION at 1: a record sealed
// by a build that stores bytes must be indistinguishable on the wire from one
// sealed by a build that stores strings, so a mixed-version fleet converges in
// both directions and no peer ever sees `state: 'unknown'`.
//
// The failure this guards is silent and total. `stringifyWithBigint` takes
// `unknown`, so a byte-shaped `record.encrypted` type-checks and serialises to
// `{"0":105,"1":110,...}` — a well-formed envelope every peer accepts, whose
// `assertRecordShape` guard then rejects, and which carries no recoverable
// ciphertext even if it did not.
describe('mirror/envelope — byte-shaped record.encrypted', () => {
  const CT = 'inner-age-ciphertext'
  const CT_BYTES = base64.decode(base64.encode(new TextEncoder().encode(CT)))

  function byteShaped(): ConversationEnvelope {
    const env = convEnvelope()
    return { ...env, record: { ...env.record, encrypted: CT_BYTES } }
  }

  it('seals a byte-shaped record and opens it back as the canonical base64 string', async () => {
    const codec = await mirrorCodec()
    const sealed = await sealEnvelope(codec, byteShaped())
    const opened = await openEnvelope(codec, sealed, {
      deviceId: DEV_A,
      kind: 'conv',
      recordId: 'conv-1',
    })
    expect(opened.kind).toBe('conv')
    expect(opened.kind === 'conv' && opened.record.encrypted).toBe(base64.encode(CT_BYTES))
  })

  // The normalisation rebuilds rather than writing through, and only the
  // rebuild's OUTPUT is otherwise asserted. `push.ts` hands `sealEnvelope` a
  // record it took straight from IDB, so an in-place write would rewrite that
  // live object's ciphertext from bytes to a string mid-pass — after which
  // `cheapFingerprint` sees a different record than the one it fingerprinted.
  // Structured clone preserves a view (offset + length over a larger buffer),
  // so a record can come back from IndexedDB as one. The wire must carry the
  // viewed bytes only — the backing buffer's neighbours are not ciphertext.
  it('seals a byte view without its backing buffer', async () => {
    const codec = await mirrorCodec()
    const backing = new Uint8Array(32).map((_, i) => i)
    const env = convEnvelope()
    const sealed = await sealEnvelope(codec, {
      ...env,
      record: { ...env.record, encrypted: backing.subarray(4, 12) },
    })
    const opened = await openEnvelope(codec, sealed, {
      deviceId: DEV_A,
      kind: 'conv',
      recordId: 'conv-1',
    })
    expect(opened.kind === 'conv' && opened.record.encrypted).toBe(
      base64.encode(backing.subarray(4, 12)),
    )
  })

  // Each seal owns its bytes. A backend that batches or defers writes holds
  // several sealed payloads at once; a shared buffer would put the last one
  // under every path.
  // A backend read can hand back a view into a pooled buffer; the opener
  // must decrypt the viewed bytes, not the buffer from offset zero.
  it('opens a sealed payload handed in as a view at a non-zero offset', async () => {
    const codec = await mirrorCodec()
    const sealed = await sealEnvelope(codec, convEnvelope())
    const padded = new Uint8Array(sealed.length + 13)
    padded.set(sealed, 7)
    const view = padded.subarray(7, 7 + sealed.length)
    const opened = await openEnvelope(codec, view, {
      deviceId: DEV_A,
      kind: 'conv',
      recordId: 'conv-1',
    })
    expect(opened).toEqual(convEnvelope())
  })

  it('returns a fresh buffer on every seal', async () => {
    const codec = await mirrorCodec()
    const first = await sealEnvelope(codec, convEnvelope())
    const second = await sealEnvelope(codec, {
      ...convEnvelope(),
      record: { ...convEnvelope().record, encrypted: 'ct-second' },
    })
    expect(first.buffer).not.toBe(second.buffer)
    const opened = await openEnvelope(codec, first, {
      deviceId: DEV_A,
      kind: 'conv',
      recordId: 'conv-1',
    })
    expect(opened.kind === 'conv' && opened.record.encrypted).toBe(convEnvelope().record.encrypted)
  })

  it('does not mutate the envelope or the record it is given', async () => {
    const codec = await mirrorCodec()
    const env = byteShaped()
    const record = env.record
    await sealEnvelope(codec, env)
    expect(env.record).toBe(record)
    expect(env.record.encrypted).toBe(CT_BYTES)
  })

  // AGE ciphertext is randomised per encryption (fresh file key, fresh X25519
  // ephemeral), so the SEALED BYTES of two runs never match. The identity that
  // is actually claimed — and the one the fleet depends on — is of the
  // envelope PLAINTEXT, which is what this compares.
  it('is indistinguishable from the same record in string shape', async () => {
    const codec = await mirrorCodec()
    const fromBytes = await openEnvelope(codec, await sealEnvelope(codec, byteShaped()), {
      deviceId: DEV_A,
      kind: 'conv',
      recordId: 'conv-1',
    })
    const fromString = await openEnvelope(
      codec,
      await sealEnvelope(codec, {
        ...convEnvelope(),
        record: { ...convEnvelope().record, encrypted: base64.encode(CT_BYTES) },
      }),
      { deviceId: DEV_A, kind: 'conv', recordId: 'conv-1' },
    )
    expect(fromBytes).toEqual(fromString)
  })

  // Same boundary on the envelope side: the guard is a type test, not a
  // length test, so a zero-length byte ciphertext must still reach the wire as
  // `''` rather than as `{}`, which every peer's assertRecordShape rejects.
  it('normalises a zero-length byte ciphertext to the empty string', async () => {
    const codec = await mirrorCodec()
    const env = convEnvelope()
    const opened = await openEnvelope(
      codec,
      await sealEnvelope(codec, {
        ...env,
        record: { ...env.record, encrypted: new Uint8Array() },
      }),
      { deviceId: DEV_A, kind: 'conv', recordId: 'conv-1' },
    )
    expect(opened.kind === 'conv' && opened.record.encrypted).toBe('')
  })

  // The paragraph above `openEnvelope`'s decrypt claims a legacy base64-TEXT
  // file "fails closed as unreadable rather than being misread", and the
  // comment added by this change tells the next author that property survives
  // removing the transcode. Both were prose. A retry-as-text fallback — the
  // exact confusion the paragraph rules out — passed 652 related tests.
  it('rejects a file whose bytes are base64 TEXT of a valid envelope', async () => {
    const codec = await mirrorCodec()
    const sealed = await sealEnvelope(codec, convEnvelope())
    const asText = new TextEncoder().encode(base64.encode(sealed))
    await expect(
      openEnvelope(codec, asText, { deviceId: DEV_A, kind: 'conv', recordId: 'conv-1' }),
    ).rejects.toThrow()
  })

  // The reader-side half of the same guarantee. `withBase64Record` keeps the
  // `{"0":82,...}` object form OFF the wire; `assertRecordShape` is what
  // refuses it if a peer running a build without that normalisation puts it
  // there. This comment block's claim that such an envelope is rejected was
  // prose until this test — the guard weakens to a truthiness check with every
  // other test still green.
  it('rejects an envelope whose inner ciphertext is the stringified-bytes object', async () => {
    const codec = await mirrorCodec()
    const env = convEnvelope()
    // Seal the shape a byte-shaped record produces under a plain JSON.stringify.
    // Both serialised forms of a Uint8Array: the object shape a plain
    // JSON.stringify produces, and the ARRAY shape any `Array.from(bytes)`
    // producer (or a peer on another language binding) writes.
    for (const encrypted of [{ 0: 222, 1: 173, 2: 190 }, [222, 173, 190]]) {
      const bad = { ...env, record: { ...env.record, encrypted } }
      const sealed = await codec.encrypt(JSON.stringify(bad), mirrorAAD(DEV_A, 'conv', 'conv-1'))
      await expect(
        openEnvelope(codec, sealed, { deviceId: DEV_A, kind: 'conv', recordId: 'conv-1' }),
      ).rejects.toThrow(MirrorEnvelopeError)
    }
  })

  // The no-observable-change half: a string-shaped record must reach the wire
  // exactly as it does today, with no re-encode canonicalising it.
  it('leaves a string-shaped record untouched', async () => {
    const codec = await mirrorCodec()
    const opened = await openEnvelope(codec, await sealEnvelope(codec, convEnvelope()), {
      deviceId: DEV_A,
      kind: 'conv',
      recordId: 'conv-1',
    })
    expect(opened.kind === 'conv' && opened.record.encrypted).toBe(CT)
  })

  // Carries the uint64 operatorId on purpose: the byte-shaped record is
  // rebuilt before serialisation, so this is where a rebuild that dropped or
  // narrowed a pub-side bigint would show up.
  it('seals a byte-shaped message record without disturbing its bigint operatorId', async () => {
    const codec = await mirrorCodec()
    const operatorId = 18_446_744_073_709_551_557n
    const env: MessageEnvelope = {
      f: MIRROR_FORMAT,
      v: 1,
      kind: 'msg',
      deviceId: DEV_A,
      stamps: { body: S },
      record: {
        id: 'msg-1',
        conversationId: 'conv-1',
        role: 'assistant',
        createdAt: '2026-08-01T00:00:00.000Z',
        terminalReason: null,
        dirty: false,
        encrypted: CT_BYTES,
        model: { operatorId, modelId: 'gpt-x' },
      },
    }
    const opened = await openEnvelope(codec, await sealEnvelope(codec, env), {
      deviceId: DEV_A,
      kind: 'msg',
      recordId: 'msg-1',
    })
    expect(opened.kind === 'msg' && opened.record.encrypted).toBe(base64.encode(CT_BYTES))
    expect(opened.kind === 'msg' && opened.record.model?.operatorId).toBe(operatorId)
  })
})
