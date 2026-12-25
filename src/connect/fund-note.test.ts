import { base64, hex } from '@scure/base'
import algosdk from 'algosdk'
import { describe, expect, it } from 'vitest'

import { deriveAgeIdentityFromRootKey } from '../auth/age-identity'
import { createAgeCodec } from '../persistence/age-codec'
import type { EncryptionCodec } from '../persistence/codec'
import {
  FUND_NOTE_PLAINTEXT_BYTES,
  MAX_ALGORAND_NOTE_BYTES,
  decodeCardNote,
  decodeGrantNote,
  encodeGrantNote,
  fundNoteCarries,
  openCardNote,
  openGrantNote,
  sealGrantNote,
} from './fund-note'
import { MAX_CONNECT_ORIGIN_BYTES, canonicalConnectOrigin } from './origin'
import { MAX_CONNECT_GENERATION } from './seed'

const ROOT = new Uint8Array(Array.from({ length: 32 }, (_, i) => (i * 7 + 0x11) & 0xff))
const OTHER_ROOT = new Uint8Array(Array.from({ length: 32 }, (_, i) => (i * 13 + 0x55) & 0xff))
const CARD = algosdk.encodeAddress(new Uint8Array(32).fill(55))
const OTHER_CARD = algosdk.encodeAddress(new Uint8Array(32).fill(56))
const WHOSE = { escrowAppId: 3628061142n, owner: algosdk.encodeAddress(new Uint8Array(32).fill(1)) }

// A 253-character host: four labels, at most 63 characters each.
const HOST_253 = ['a'.repeat(63), 'b'.repeat(63), 'c'.repeat(63), 'd'.repeat(61)].join('.')
const LONGEST = `https://${HOST_253}:65535`
const SHORTEST = 'https://a.co'
const LARGEST_ID = '18446744073709551615'

const noteCodec = (root = ROOT, options: { aadTag?: string } | undefined = { aadTag: 'aad:zs' }) =>
  createAgeCodec(deriveAgeIdentityFromRootKey(root, 'dek.connect.note'), options)

const pad = (json: string) => json.padEnd(FUND_NOTE_PLAINTEXT_BYTES, ' ')

describe('the note’s fixed sizes', () => {
  it('pads the plaintext to 320 bytes, under the 1024-byte note limit', () => {
    expect(FUND_NOTE_PLAINTEXT_BYTES).toBe(320)
    expect(MAX_ALGORAND_NOTE_BYTES).toBe(1024)
  })

  it('fits the longest origin and the largest grant id', () => {
    expect(LONGEST).toHaveLength(MAX_CONNECT_ORIGIN_BYTES)
    const plaintext = encodeGrantNote({ origin: LONGEST, grantId: LARGEST_ID })
    expect(plaintext).toHaveLength(320)
    expect(plaintext.trimEnd()).toHaveLength(308)
    expect(plaintext.trimEnd()).toBe(`{"v":2,"g":"${LARGEST_ID}","o":"${LONGEST}"}`)
  })

  // The reader's limits are literals frozen in fund-note.ts (267 bytes, 2^32-1).
  // A writer limit raised past them would write notes no reader can open.
  it('never lets the writer accept more than the reader reads', () => {
    expect(MAX_CONNECT_ORIGIN_BYTES).toBeLessThanOrEqual(267)
    expect(MAX_CONNECT_GENERATION).toBeLessThanOrEqual(4294967295)
  })
})

describe('encodeGrantNote', () => {
  // The on-chain plaintext, byte for byte.
  it('writes the exact plaintext', () => {
    const plaintext = encodeGrantNote({ origin: 'https://app.example.com', grantId: '3' })
    expect(plaintext).toBe('{"v":2,"g":"3","o":"https://app.example.com"}' + ' '.repeat(275))
    expect(new TextEncoder().encode(plaintext)).toHaveLength(320)
  })

  it.each([
    ['an origin one byte too long', `https://e${HOST_253}:65535`, '1'],
    ['an http origin', 'http://example.com', '1'],
    ['an origin with a path', 'https://example.com/x', '1'],
    ['an origin not in canonical case', 'https://App.example.com', '1'],
    // U+212A KELVIN SIGN, which lowercases to an ASCII `k`.
    ['a non-ASCII origin', 'https://\u212aexample.com', '1'],
    ['a non-ASCII origin', 'https://bücher.example', '1'],
    ['a quote in the host', 'https://a"b.example.com', '1'],
    ['grant 0', 'https://app.example.com', '0'],
    ['a grant with a leading zero', 'https://app.example.com', '07'],
    ['grant -1', 'https://app.example.com', '-1'],
    ['grant 2^64', 'https://app.example.com', '18446744073709551616'],
    ['no grant', 'https://app.example.com', ''],
  ])('refuses %s', (_name, origin, grantId) => {
    expect(() => encodeGrantNote({ origin, grantId })).toThrow(/connect: fund note/)
  })

  it('answers whether a note can carry an origin, as it would write one', () => {
    for (const origin of [SHORTEST, LONGEST, 'http://localhost:5174']) {
      expect(fundNoteCarries(origin)).toBe(true)
    }
    for (const origin of ['http://example.com', `https://e${HOST_253}:65535`, '']) {
      expect(fundNoteCarries(origin)).toBe(false)
    }
  })
})

// One note, one spelling: a reader never chooses between two readings. The
// same list for both versions, `g` being a number in the first and the
// decimal text of a uint64 in the second.
const misspelled = (v: number, g: string, wrongG: [string, string][]): [string, string][] => {
  const json = `{"v":${v},"g":${g},"o":"https://a.co"}`
  const from = (origin: string) => pad(`{"v":${v},"g":${g},"o":"${origin}"}`)
  return [
    ['one byte short', json.padEnd(319, ' ')],
    ['one byte long', json.padEnd(321, ' ')],
    ['unpadded', json],
    ['reordered keys', pad(`{"g":${g},"v":${v},"o":"https://a.co"}`)],
    ['an extra key', pad(`{"v":${v},"g":${g},"o":"https://a.co","x":1}`)],
    ['a duplicated key', pad(`{"v":${v},"g":${g},"o":"https://b.co","o":"https://a.co"}`)],
    ['a space after a colon', pad(`{"v":${v},"g": ${g},"o":"https://a.co"}`)],
    ['leading padding', ` ${json}`.padEnd(320, ' ')],
    ['tabs as padding', json.padEnd(320, '\t')],
    ['NULs as padding', json.padEnd(320, '\0')],
    ['an escaped origin', from('https:\\/\\/a.co')],
    ['a quote in the origin', from('https://a\\"b.co')],
    ['a backslash in the origin', from('https://a\\\\b.co')],
    ['a space in the origin', from('https://a b.co')],
    ['a non-ASCII origin', from('https://bücher.example')],
    ['an escaped non-ASCII origin', from('https://b\\u00fccher.example')],
    ['an ftp origin', from('ftp://x')],
    ['an origin with no scheme', from('example.com')],
    ['a scheme and nothing after it', from('https://')],
    ['an origin of 268 bytes', from(`https://e${HOST_253}:65535`)],
    ['the other version', pad(`{"v":${3 - v},"g":${g},"o":"https://a.co"}`)],
    ['version as a string', pad(`{"v":"${v}","g":${g},"o":"https://a.co"}`)],
    ['origin as a number', pad(`{"v":${v},"g":${g},"o":1}`)],
    ['a missing origin', pad(`{"v":${v},"g":${g}}`)],
    ['an array', pad(`[${v},${g},"https://a.co"]`)],
    ['null', pad('null')],
    ['not JSON', pad(json.slice(0, -1))],
    ['all padding', ' '.repeat(320)],
    ...wrongG.map(([name, wrong]): [string, string] => [
      name,
      pad(`{"v":${v},"g":${wrong},"o":"https://a.co"}`),
    ]),
  ]
}

// The reader checks the frozen grammar, never today's origin policy: a policy
// that tightens later must not turn notes already on chain into garbage.
const REFUSED_TODAY = [
  ['http from a non-loopback host', 'http://example.com'],
  ['an upper-case host', 'https://APP.example.com'],
  ['a path', 'https://a.co/'],
]

describe('decodeGrantNote', () => {
  it('reads back what encodeGrantNote writes', () => {
    for (const note of [
      { origin: SHORTEST, grantId: '1' },
      { origin: 'http://localhost:5174', grantId: '7' },
      { origin: LONGEST, grantId: LARGEST_ID },
    ]) {
      expect(decodeGrantNote(encodeGrantNote(note))).toEqual(note)
    }
  })

  it.each(
    misspelled(2, '"3"', [
      ['grant as a number', '3'],
      ['grant 0', '"0"'],
      ['a grant with a leading zero', '"03"'],
      ['a grant past the largest', '"18446744073709551616"'],
      ['a grant with a space', '"3 "'],
    ]),
  )('refuses %s', (_name, plaintext) => {
    expect(decodeGrantNote(plaintext)).toBeNull()
  })

  // The control for the list above: each case differs from this in one way.
  it('accepts the plaintext those cases are variations of', () => {
    expect(decodeGrantNote(pad('{"v":2,"g":"3","o":"https://a.co"}'))).toEqual({
      origin: 'https://a.co',
      grantId: '3',
    })
  })

  it.each(REFUSED_TODAY)('keeps reading a note whose origin has %s', (_name, origin) => {
    expect(canonicalConnectOrigin(origin)).not.toBe(origin)
    expect(decodeGrantNote(pad(`{"v":2,"g":"3","o":"${origin}"}`))).toEqual({
      origin,
      grantId: '3',
    })
  })
})

// Version 1, which no build writes any more and every build must read.
describe('decodeCardNote', () => {
  it.each(
    misspelled(1, '3', [
      ['generation 1.5', '1.5'],
      ['generation -1', '-1'],
      ['generation as a string', '"3"'],
      ['generation in exponent form', '3e0'],
      ['a negative zero generation', '-0'],
      ['a generation past the largest', '4294967296'],
    ]),
  )('refuses %s', (_name, plaintext) => {
    expect(decodeCardNote(plaintext)).toBeNull()
  })

  it('accepts the plaintext those cases are variations of', () => {
    expect(decodeCardNote(pad('{"v":1,"g":3,"o":"https://a.co"}'))).toEqual({
      origin: 'https://a.co',
      generation: 3,
    })
  })

  it('reads the longest origin and the largest generation the grammar allows', () => {
    expect(decodeCardNote(pad(`{"v":1,"g":4294967295,"o":"${LONGEST}"}`))).toEqual({
      origin: LONGEST,
      generation: 4294967295,
    })
  })

  it.each(REFUSED_TODAY)('keeps reading a note whose origin has %s', (_name, origin) => {
    expect(decodeCardNote(pad(`{"v":1,"g":3,"o":"${origin}"}`))).toEqual({ origin, generation: 3 })
  })
})

// What it guards: a note written today must open under every later version of
// this code, the codec and the age library. It is on chain forever, so if this
// fails the change is wrong, not the literal.
describe('the note — frozen on-chain artefacts', () => {
  const FROZEN_ROOT = hex.decode('03203d5a7794b1ceeb0825425f7c99b6d3f00d2a4764819ebbd8f5122f4c6986')
  const FROZEN_ADDRESS = 'FIVCUKRKFIVCUKRKFIVCUKRKFIVCUKRKFIVCUKRKFIVCUKRKFIVM7352EQ'
  const FROZEN_CARD_NOTE =
    'YWdlLWVuY3J5cHRpb24ub3JnL3YxCi0+IFgyNTUxOSBsU1RBbDhBbWZBQ3FQMGtvclRlUlIzeFFBQkpLeGcrTnhPUHBETm13dVZNCkJYbTgxT1ZRczVyYWpqTzdpQ3J2WksvbVdzK1lqY0lhc0dQTlBMaGgxUzAKLT4gYWFkOnpzCnROVDlMd1BoWDVHeEs5MXJDSExZY3J2M0gyU1M1N3EyaHc4dWZBV3h3a1kKLS0tIGNNQXZ2S3JOb0RPYUxZdlBJaHR4Q29rZ0hMTlI3cjZqaHdGZll1Y252RncKTQ0m3saG1SMbj1L7iG/ChQHDyxdtgZIvmtFBi/GoDanMrc6FFLYLrKqz9ZX0egD+twyw7pa8J3VnYlZyPWXKoeY9LNIsCEQXmSzCWV5UAsmtwlfMhlruW1WjZc6bWXZoSjZbjERbgZA+6/4EiO8Gqovt6Wki/pmHEnJvDUADNuCgi+Tt8QeKJzg+GUumhm50w2VMVnuBy5EvDzHXat776VtMa0mb8uBX1xDGdk8dOa3lAA06rMK/710m4tWMuoBPT44zCQ4CGdCSL/3IKZlIKLm541AZ6eZasQIDnObZr2b4/rHQwcR0OYbW7BytiFyGnJ6D5ohbpwlKgJfYD/HmmMLeQZjdpVuFyvgYZz4PvMSFQAhipwnIPuJn5W3v8hl3zvGbWpt7YXRWyGGmZJlm2RlZA0eje3JIkpyKV2sduI3WpQvxDGrtXljTKPMFr0r8hFePiciDGjT5032hxjcZbg=='
  const FROZEN_GRANT_NOTE =
    'YWdlLWVuY3J5cHRpb24ub3JnL3YxCi0+IFgyNTUxOSBiTnN5MWRIWk02Q2xOL2JpWGNXRGtjRVp3cjZEWnhLcmFWelJtTm4rVUJzCkZYVy84emFTSkhsSWYxWlEwTzB5amU2ZGs3VzAvTjk1WmkxTmYxYjAzbFEKLT4gYWFkOnpzCkJsRjdRRURHRkh2cjVhc0NBcWxEZzdJUVFTaWdzQ2lZbE8xOWJqN21Kb0UKLS0tICtEUXJqUlZyTHdVT0EzMmc2dkQxUUsveUFqZGkyTDlQV0pPZUIvSDkzdGMKifJzC5/8K1i2468pINhfMbB6bk+nk4ofUZax6AxDozh22sSJppD4/xcS9/gmEaCGY66S/BM7OOOQqB+dBMCpg0ZwJVQfoo5xMdvUcnVlVO1moNcFMCH2/j3Oq0X+D5KORTIePjie/4+nVQZLehYAl4xt/plkslAp0Q9DXGQ9CuJ8ZRtQlXi+R4CvtRGO2T5WMwQGPceOU3m4bTnqlswtBnzHuz7FUuNTxjahkthSrMsO74TevfkxRVyqUU63jlIEZ2SgVv4ndPvX1CEfh8Ysa4vrB9OC1I49KO7S6RvMMmEeEHVJzyldMf1I7WGWEa5FY0kHksZ66TZTFvpYVLmUiqAMe9ZMOf88pucOFIcmSmi0TZkLOXRvYqrAD+OSV6GoCGIfXqXi6JytLw/3gsyZjzuIfwdvSwnwKrqMX8OlMCvgjkAXu5OryJm3RfZ5neiNZnwFnn3nKyyuSugfKYnAfQ=='
  const frozenCodec = () =>
    createAgeCodec(deriveAgeIdentityFromRootKey(FROZEN_ROOT, 'dek.connect.note'), {
      aadTag: 'aad:zs',
    })

  it('opens a card’s note sealed by an earlier build', async () => {
    const note = base64.decode(FROZEN_CARD_NOTE)
    expect(await openCardNote(note, FROZEN_ADDRESS, await frozenCodec())).toEqual({
      origin: 'https://app.example.com',
      generation: 12345,
    })
  })

  it('opens a grant’s note sealed by an earlier build', async () => {
    const note = base64.decode(FROZEN_GRANT_NOTE)
    const whose = { escrowAppId: 3628061142n, owner: FROZEN_ADDRESS }
    expect(await openGrantNote(note, whose, await frozenCodec())).toEqual({
      origin: 'https://app.example.com',
      grantId: '12345',
    })
  })

  // One size and one stanza for both, so neither the version nor the site
  // shows from outside.
  it.each([
    ['card', FROZEN_CARD_NOTE],
    ['grant', FROZEN_GRANT_NOTE],
  ])('a %s’s is 574 bytes with an X25519 recipient and the aad:zs stanza', (_name, text) => {
    const bytes = base64.decode(text)
    expect(bytes).toHaveLength(574)
    const header = new TextDecoder('latin1').decode(bytes.subarray(0, 300))
    expect(header.startsWith('age-encryption.org/v1\n-> X25519 ')).toBe(true)
    expect(header).toContain('\n-> aad:zs\n')
  })
})

describe('sealGrantNote and openGrantNote', () => {
  const NOTE = { origin: SHORTEST, grantId: '9' }

  it('round-trips through a real codec', async () => {
    const codec = await noteCodec()
    expect(await openGrantNote(await sealGrantNote(NOTE, WHOSE, codec), WHOSE, codec)).toEqual(NOTE)
  })

  // The note's size must not tell a chain reader how long the origin is.
  it('seals the shortest and the longest note to the same 574 bytes', async () => {
    const codec = await noteCodec()
    const longest = { origin: LONGEST, grantId: LARGEST_ID }
    const sealed = await sealGrantNote(longest, WHOSE, codec)
    expect(await sealGrantNote(NOTE, WHOSE, codec)).toHaveLength(574)
    expect(sealed).toHaveLength(574)
    expect(await openGrantNote(sealed, WHOSE, codec)).toEqual(longest)
  })

  // Pins the AAD: a note sealed by hand under it opens.
  it('binds the note to its version, the escrow app and the owner', async () => {
    const codec = await noteCodec()
    const aad = new TextEncoder().encode(`connect:note:v2:3628061142:${WHOSE.owner}`)
    const byHand = await codec.encrypt(encodeGrantNote(NOTE), aad)
    expect(await openGrantNote(byHand, WHOSE, codec)).toEqual(NOTE)
  })

  // A grant's number is one escrow app's: read for another, it would name
  // some other grant.
  it('does not open for another escrow, another owner, or as a card’s', async () => {
    const codec = await noteCodec()
    const sealed = await sealGrantNote(NOTE, WHOSE, codec)
    expect(await openGrantNote(sealed, { ...WHOSE, escrowAppId: 1n }, codec)).toBeNull()
    expect(await openGrantNote(sealed, { ...WHOSE, owner: CARD }, codec)).toBeNull()
    expect(await openCardNote(sealed, WHOSE.owner, codec)).toBeNull()
  })

  it('does not open under another identity, or the default stanza tag', async () => {
    const sealed = await sealGrantNote(NOTE, WHOSE, await noteCodec())
    expect(await openGrantNote(sealed, WHOSE, await noteCodec(OTHER_ROOT))).toBeNull()
    expect(await openGrantNote(sealed, WHOSE, await noteCodec(ROOT, {}))).toBeNull()
  })

  // Decrypting is not enough: what comes out must be a note.
  it('opens to null when the plaintext is not a note', async () => {
    const codec = await noteCodec()
    const aad = new TextEncoder().encode(`connect:note:v2:3628061142:${WHOSE.owner}`)
    const notANote = await codec.encrypt(pad('{"v":3,"g":"1","o":"https://a.co"}'), aad)
    expect(await openGrantNote(notANote, WHOSE, codec)).toBeNull()
    expect(await openGrantNote(new Uint8Array(574), WHOSE, codec)).toBeNull()
    expect(await openGrantNote(new Uint8Array(0), WHOSE, codec)).toBeNull()
  })

  it('refuses a note it would not encode, before encrypting', async () => {
    let calls = 0
    const codec: EncryptionCodec = {
      encrypt: async () => {
        calls++
        return new Uint8Array(1)
      },
      decrypt: async () => '',
    }
    const bad = { origin: 'http://example.com', grantId: '1' }
    await expect(sealGrantNote(bad, WHOSE, codec)).rejects.toThrow(/not canonical/)
    expect(calls).toBe(0)
  })

  it.each([
    [0, true],
    [1, false],
    [1024, false],
    [1025, true],
  ])('with a codec that returns %i bytes, throws: %s', async (length, throws) => {
    const codec: EncryptionCodec = {
      encrypt: async () => new Uint8Array(length),
      decrypt: async () => '',
    }
    const sealing = sealGrantNote(NOTE, WHOSE, codec)
    if (throws) await expect(sealing).rejects.toThrow(/sealed fund note/)
    else expect(await sealing).toHaveLength(length)
  })
})

describe('openCardNote', () => {
  const sealed = async (codec: EncryptionCodec) =>
    codec.encrypt(
      pad('{"v":1,"g":3,"o":"https://a.co"}'),
      new TextEncoder().encode(`connect:note:v1:${CARD}`),
    )

  it('opens for the card it was sent to, and no other', async () => {
    const codec = await noteCodec()
    const note = await sealed(codec)
    expect(await openCardNote(note, CARD, codec)).toEqual({ origin: 'https://a.co', generation: 3 })
    expect(await openCardNote(note, OTHER_CARD, codec)).toBeNull()
    expect(await openGrantNote(note, WHOSE, codec)).toBeNull()
  })

  it('opens garbage to null', async () => {
    const codec = await noteCodec()
    expect(await openCardNote(new Uint8Array(574), CARD, codec)).toBeNull()
    expect(await openCardNote(new Uint8Array(0), CARD, codec)).toBeNull()
  })
})
