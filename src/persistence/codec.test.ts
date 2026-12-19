import { base64 } from '@scure/base'
import { describe, expect, it } from 'vitest'
import {
  conversationAAD,
  identityCodec,
  messageAAD,
  normalizeCiphertextForStorage,
  toCiphertextBase64,
  toCiphertextBytes,
} from './codec.ts'

describe('AAD helpers', () => {
  it('conversationAAD produces conv:{id} bytes', () => {
    const bytes = conversationAAD('abc-123')
    expect(new TextDecoder().decode(bytes)).toBe('conv:abc-123')
  })

  it('messageAAD produces msg:{conversationId}:{id} bytes', () => {
    const bytes = messageAAD('c1', 'm1')
    expect(new TextDecoder().decode(bytes)).toBe('msg:c1:m1')
  })
})

describe('identityCodec', () => {
  it('round-trips ASCII plaintext', async () => {
    const codec = identityCodec()
    const aad = new Uint8Array([1, 2, 3])
    const ct = await codec.encrypt('hello world', aad)
    expect(ct).not.toBe('hello world')
    const pt = await codec.decrypt(ct, aad)
    expect(pt).toBe('hello world')
  })

  it('round-trips unicode plaintext', async () => {
    const codec = identityCodec()
    const aad = new Uint8Array()
    const input = 'café — 日本語 — 🎉'
    const ct = await codec.encrypt(input, aad)
    const pt = await codec.decrypt(ct, aad)
    expect(pt).toBe(input)
  })
})

// The at-rest ciphertext migration
// stores raw AGE bytes in IDB while every external format stays base64. These
// two helpers are the single crossing point between the shapes.
describe('toCiphertextBytes', () => {
  it('base64-decodes a legacy string record', () => {
    const bytes = new Uint8Array([0xde, 0xad, 0xbe, 0xef, 0x00, 0x7f])
    expect(toCiphertextBytes(base64.encode(bytes))).toEqual(bytes)
  })

  it('passes bytes through untouched, without copying', () => {
    const bytes = new Uint8Array([1, 2, 3])
    expect(toCiphertextBytes(bytes)).toBe(bytes)
  })

  // `toCiphertextBytes` is the ONE place a legacy string becomes bytes, so the
  // base64 dialect it accepts is a compatibility contract, not an
  // implementation detail. Every case below currently fails closed; each could
  // be loosened (a `.trim()`, a URL-safe alphabet map, tolerating missing
  // padding) with the rest of the suite green, after which a blob that is not
  // our ciphertext decodes to plausible-looking wrong bytes instead of
  // throwing — and the caller's per-record catch turns that into a silently
  // dropped record rather than an error.
  it('rejects a string that is not base64 rather than yielding wrong bytes', () => {
    expect(() => toCiphertextBytes('not base64!!')).toThrow()
  })

  it('rejects non-canonical base64 rather than repairing it', () => {
    expect(() => toCiphertextBytes('3q2+\n7wB/QQ==')).toThrow() // embedded newline
    expect(() => toCiphertextBytes('  3q2+7w==  ')).toThrow() // surrounding whitespace
    expect(() => toCiphertextBytes('3q2+7wB/QQ')).toThrow() // missing padding
    expect(() => toCiphertextBytes('-_8=')).toThrow() // URL-safe alphabet
  })

  // A backend read can hand back a Uint8Array that is a VIEW into a larger
  // buffer (a Node Buffer is one). Reinterpreting it as its whole backing
  // buffer would decrypt the wrong bytes, and the surrounding bytes are
  // whatever the pool last held.
  it('preserves a byte view rather than widening it to its backing buffer', () => {
    const backing = new Uint8Array([9, 9, 0xde, 0xad, 0xbe])
    const view = backing.subarray(2)
    expect(toCiphertextBytes(view)).toEqual(new Uint8Array([0xde, 0xad, 0xbe]))
    expect(toCiphertextBase64(view)).toBe(toCiphertextBase64(new Uint8Array([0xde, 0xad, 0xbe])))
  })

  // The byte branch must do NOTHING. Real AGE ciphertext can be all-ASCII and
  // a multiple of four bytes long by chance, so any content sniff that
  // "helpfully" base64-decodes byte input would corrupt those records — and
  // every caller's per-site catch turns that into a silent "prompt cleared" /
  // "re-embed the document" / "no such profile" rather than an error.
  // The `{"0":222,"1":173,...}` object is what a byte-shaped record becomes
  // under a plain JSON.stringify, and both write-side boundaries exist to keep
  // it off the wire. Tolerance must therefore stop at exactly two shapes:
  // extending it to reconstruct that object would make the unrecoverable form
  // readable here while every peer's shape guard still rejects it, turning a
  // loud failure into a silent divergence.
  // The error CLASS and message are the guard's whole point: AGE throws too,
  // but from inside the decrypter and about the payload ("this.buf.indexOf is
  // not a function"). A bare `.toThrow()` here would pass against that, which
  // is the state this guard exists to improve on.
  it('fails closed on a shape that is neither string nor bytes', () => {
    for (const bad of [{ 0: 222, 1: 173 }, null, undefined, new ArrayBuffer(4)]) {
      expect(() => toCiphertextBytes(bad as never)).toThrow(TypeError)
      expect(() => toCiphertextBytes(bad as never)).toThrow(/neither a string nor bytes/)
    }
  })

  // Every TypedArray over the buffer is a legitimate at-rest shape — a backend
  // can hand back whichever view it likes — so the guard must accept any view,
  // not just Uint8Array.
  it('accepts any byte view, not only Uint8Array', () => {
    const backing = new Uint8Array([0xde, 0xad, 0xbe, 0xef]).buffer
    expect(() => toCiphertextBytes(new Uint8Array(backing) as never)).not.toThrow()
    expect(() => toCiphertextBytes(new DataView(backing) as never)).not.toThrow()
  })

  it('never re-interprets byte input that happens to look like base64', () => {
    const looksLikeBase64 = new TextEncoder().encode('3q2+7w==')
    expect(toCiphertextBytes(looksLikeBase64)).toEqual(looksLikeBase64)
  })

  it('round-trips a zero-length ciphertext through both shapes', () => {
    expect(toCiphertextBase64(new Uint8Array())).toBe('')
    expect(toCiphertextBytes('')).toEqual(new Uint8Array())
  })
})

describe('toCiphertextBase64', () => {
  it('encodes byte-shaped ciphertext', () => {
    const bytes = new Uint8Array([0xde, 0xad, 0xbe, 0xef, 0x00, 0x7f])
    expect(toCiphertextBase64(bytes)).toBe(base64.encode(bytes))
  })

  // Returning the string verbatim is what makes this release non-observable:
  // a re-encode would canonicalise (and so silently rewrite) an existing blob.
  it('returns a string verbatim rather than round-tripping it', () => {
    const s = 'already-base64-or-not'
    expect(toCiphertextBase64(s)).toBe(s)
  })

  // The case that separates "passes through" from "canonicalises": a legacy
  // blob that is NOT canonical base64. `toCiphertextBytes` rejects these
  // outright; its declared inverse must hand them back byte-for-byte rather
  // than quietly repairing them at the archive and envelope boundaries.
  it('passes a non-canonical string through without repairing it', () => {
    expect(toCiphertextBase64('3q2+\n7wB/QQ==')).toBe('3q2+\n7wB/QQ==')
    expect(toCiphertextBase64('  3q2+7w==  ')).toBe('  3q2+7w==  ')
    expect(toCiphertextBase64('-_8=')).toBe('-_8=')
  })

  it('is the inverse of toCiphertextBytes on canonical base64', () => {
    const bytes = new Uint8Array(Array.from({ length: 64 }, (_, i) => (i * 37) & 0xff))
    expect(toCiphertextBytes(toCiphertextBase64(bytes))).toEqual(bytes)
  })
})

describe('identityCodec byte tolerance', () => {
  // This double is not encryption, so the honest byte form of its wire is the
  // plaintext's own UTF-8 — which is what it will write once `encrypt` stops
  // returning base64.
  it('decodes a Uint8Array as UTF-8 plaintext', async () => {
    const codec = identityCodec()
    const input = 'café — 日本語 — 🎉'
    const pt = await codec.decrypt(new TextEncoder().encode(input), new Uint8Array())
    expect(pt).toBe(input)
  })

  // Both branches must FAIL rather than return replacement characters: every
  // caller treats a throw as "skip this record" and a return as the plaintext,
  // so a lenient double would pass suites the real codec fails. `//5B` decodes
  // to 0xff 0xfe 0x41 — valid base64, invalid UTF-8.
  it('fails closed on bytes that are not valid UTF-8, in both shapes', async () => {
    const codec = identityCodec()
    const aad = new Uint8Array()
    const notUtf8 = new Uint8Array([0xff, 0xfe, 0x41])
    // Paired with a VALID byte decrypt, so this cannot pass against a codec
    // that simply rejects every Uint8Array it is handed.
    await expect(codec.decrypt(new TextEncoder().encode('ok'), aad)).resolves.toBe('ok')
    await expect(codec.decrypt(notUtf8, aad)).rejects.toThrow(TypeError)
    await expect(codec.decrypt('//5B', aad)).rejects.toThrow(URIError)
  })

  // TextDecoder strips a leading U+FEFF by default while atob/escape keeps it,
  // so without `ignoreBOM` the two branches are different functions and a
  // plaintext starting with a BOM loses a character through the byte shape.
  it('preserves a leading BOM identically in both shapes', async () => {
    const codec = identityCodec()
    const aad = new Uint8Array()
    const input = '\uFEFFhello'
    expect(await codec.decrypt(new TextEncoder().encode(input), aad)).toBe(input)
    expect(await codec.decrypt(btoa(unescape(encodeURIComponent(input))), aad)).toBe(input)
  })

  // The write-side guard: every round-trip here returns through the TOLERANT
  // decrypt, so a double that quietly went back to emitting base64 would pass
  // this whole file and be caught only by unrelated downstream suites.
  // `ArrayBuffer.isView`, not `toBeInstanceOf`: TextEncoder output is
  // cross-realm under jsdom.
  it('encrypt returns the plaintext\u2019s own UTF-8 bytes', async () => {
    const ct = await identityCodec().encrypt('caf\u00e9 bytes', new Uint8Array())
    expect(ArrayBuffer.isView(ct)).toBe(true)
    expect(Array.from(ct)).toEqual(Array.from(new TextEncoder().encode('caf\u00e9 bytes')))
  })

  // The legacy string shape is built by hand: `encrypt` no longer produces it.
  it('still decodes the legacy base64 string shape', async () => {
    const codec = identityCodec()
    const aad = new Uint8Array([1, 2, 3])
    expect(await codec.decrypt(btoa('hello'), aad)).toBe('hello')
  })
})

// The ingress seams — pull-apply and backup import — write records whose
// ciphertext arrives base64-shaped from a fixed external format. Normalising
// there is what stops a converging store being re-seeded with the legacy shape.
describe('normalizeCiphertextForStorage', () => {
  const record = (encrypted: string | Uint8Array) => ({ id: 'r', encrypted })

  it('converts a canonical base64 string to the bytes it encodes', () => {
    const bytes = new Uint8Array([0xde, 0xad, 0xbe, 0xef, 0x00])
    const out = normalizeCiphertextForStorage(record(base64.encode(bytes)))
    expect(ArrayBuffer.isView(out.encrypted)).toBe(true)
    expect(Array.from(out.encrypted as Uint8Array)).toEqual(Array.from(bytes))
    expect(out.id).toBe('r')
  })

  // Verbatim rather than a throw: a throw at the pull-apply site escapes the
  // whole pass and wedges the mirror on that one file forever, and at backup
  // import it replaces a `HistoryBackupError` with a bare decoder error. The
  // record fails closed at decrypt exactly as it did before.
  it('keeps a string the canonical decoder rejects verbatim, as the same object', () => {
    for (const bad of ['not base64!', 'YQ==YQ==', 'YWJj\n']) {
      const input = record(bad)
      const out = normalizeCiphertextForStorage(input)
      expect(out).toBe(input)
      expect(out.encrypted).toBe(bad)
    }
  })

  it('returns a byte-shaped record as the same object, without copying', () => {
    const input = record(new Uint8Array([1, 2, 3]))
    expect(normalizeCiphertextForStorage(input)).toBe(input)
  })

  it('does not mutate the record it is given', () => {
    const input = record('AQID')
    const out = normalizeCiphertextForStorage(input)
    expect(input.encrypted).toBe('AQID')
    expect(out).not.toBe(input)
  })

  it('round-trips the empty ciphertext to zero bytes', () => {
    const out = normalizeCiphertextForStorage(record(''))
    expect(ArrayBuffer.isView(out.encrypted)).toBe(true)
    expect((out.encrypted as Uint8Array).length).toBe(0)
  })
})
