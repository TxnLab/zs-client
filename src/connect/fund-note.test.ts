import { base64, hex } from '@scure/base'
import algosdk from 'algosdk'
import { describe, expect, it } from 'vitest'

import { deriveAgeIdentityFromRootKey } from '../auth/age-identity'
import { createAgeCodec } from '../persistence/age-codec'
import type { EncryptionCodec } from '../persistence/codec'
import {
  FUND_NOTE_PLAINTEXT_BYTES,
  MAX_ALGORAND_NOTE_BYTES,
  decodeFundNote,
  encodeFundNote,
  openFundNote,
  sealFundNote,
} from './fund-note'
import { MAX_CONNECT_ORIGIN_BYTES, canonicalConnectOrigin } from './origin'
import { MAX_CONNECT_GENERATION } from './seed'

const ROOT = new Uint8Array(Array.from({ length: 32 }, (_, i) => (i * 7 + 0x11) & 0xff))
const OTHER_ROOT = new Uint8Array(Array.from({ length: 32 }, (_, i) => (i * 13 + 0x55) & 0xff))
const CARD = algosdk.encodeAddress(new Uint8Array(32).fill(55))
const OTHER_CARD = algosdk.encodeAddress(new Uint8Array(32).fill(56))

// A 253-character host: four labels, at most 63 characters each.
const HOST_253 = ['a'.repeat(63), 'b'.repeat(63), 'c'.repeat(63), 'd'.repeat(61)].join('.')
const LONGEST = `https://${HOST_253}:65535`
const SHORTEST = 'https://a.co'

const noteCodec = (root = ROOT, options: { aadTag?: string } | undefined = { aadTag: 'aad:zs' }) =>
  createAgeCodec(deriveAgeIdentityFromRootKey(root, 'dek.connect.note'), options)

const pad = (json: string) => json.padEnd(FUND_NOTE_PLAINTEXT_BYTES, ' ')

describe('the fund note’s fixed sizes', () => {
  it('pads the plaintext to 320 bytes, under the 1024-byte note limit', () => {
    expect(FUND_NOTE_PLAINTEXT_BYTES).toBe(320)
    expect(MAX_ALGORAND_NOTE_BYTES).toBe(1024)
  })

  it('fits the longest origin and the largest generation', () => {
    expect(LONGEST).toHaveLength(MAX_CONNECT_ORIGIN_BYTES)
    const plaintext = encodeFundNote({ origin: LONGEST, generation: MAX_CONNECT_GENERATION })
    expect(plaintext).toHaveLength(320)
    expect(plaintext.trimEnd()).toHaveLength(296)
    expect(plaintext.trimEnd()).toBe(`{"v":1,"g":4294967295,"o":"${LONGEST}"}`)
  })

  // The reader's limits are literals frozen in fund-note.ts (267 bytes, 2^32-1).
  // A writer limit raised past them would write notes no reader can open.
  it('never lets the writer accept more than the reader reads', () => {
    expect(MAX_CONNECT_ORIGIN_BYTES).toBeLessThanOrEqual(267)
    expect(MAX_CONNECT_GENERATION).toBeLessThanOrEqual(4294967295)
  })
})

describe('encodeFundNote', () => {
  // The on-chain plaintext, byte for byte.
  it('writes the exact plaintext', () => {
    const plaintext = encodeFundNote({ origin: 'https://app.example.com', generation: 3 })
    expect(plaintext).toBe('{"v":1,"g":3,"o":"https://app.example.com"}' + ' '.repeat(277))
    expect(new TextEncoder().encode(plaintext)).toHaveLength(320)
  })

  it.each([
    ['an origin one byte too long', `https://e${HOST_253}:65535`, 0],
    ['an http origin', 'http://example.com', 0],
    ['an origin with a path', 'https://example.com/x', 0],
    ['an origin not in canonical case', 'https://App.example.com', 0],
    // U+212A KELVIN SIGN, which lowercases to an ASCII `k`.
    ['a non-ASCII origin', 'https://Kexample.com', 0],
    ['a non-ASCII origin', 'https://bücher.example', 0],
    ['a quote in the host', 'https://a"b.example.com', 0],
    ['generation -1', 'https://app.example.com', -1],
    ['generation 1.5', 'https://app.example.com', 1.5],
    ['generation 2^32', 'https://app.example.com', 2 ** 32],
    ['generation NaN', 'https://app.example.com', Number.NaN],
  ])('refuses %s', (_name, origin, generation) => {
    expect(() => encodeFundNote({ origin, generation })).toThrow(/connect: fund note/)
  })

  it('takes generation 0 and the largest one', () => {
    expect(() => encodeFundNote({ origin: SHORTEST, generation: 0 })).not.toThrow()
    expect(() =>
      encodeFundNote({ origin: SHORTEST, generation: MAX_CONNECT_GENERATION }),
    ).not.toThrow()
  })
})

describe('decodeFundNote', () => {
  it('reads back what encodeFundNote writes', () => {
    for (const note of [
      { origin: SHORTEST, generation: 0 },
      { origin: 'http://localhost:5174', generation: 7 },
      { origin: LONGEST, generation: MAX_CONNECT_GENERATION },
    ]) {
      expect(decodeFundNote(encodeFundNote(note))).toEqual(note)
    }
  })

  // One note, one spelling: a reader never chooses between two readings.
  it.each([
    ['one byte short', '{"v":1,"g":3,"o":"https://a.co"}'.padEnd(319, ' ')],
    ['one byte long', '{"v":1,"g":3,"o":"https://a.co"}'.padEnd(321, ' ')],
    ['unpadded', '{"v":1,"g":3,"o":"https://a.co"}'],
    ['reordered keys', pad('{"g":3,"v":1,"o":"https://a.co"}')],
    ['an extra key', pad('{"v":1,"g":3,"o":"https://a.co","x":1}')],
    ['a duplicated key', pad('{"v":1,"g":3,"o":"https://b.co","o":"https://a.co"}')],
    ['a space after a colon', pad('{"v":1,"g": 3,"o":"https://a.co"}')],
    ['leading padding', ` ${'{"v":1,"g":3,"o":"https://a.co"}'}`.padEnd(320, ' ')],
    ['tabs as padding', '{"v":1,"g":3,"o":"https://a.co"}'.padEnd(320, '\t')],
    ['NULs as padding', '{"v":1,"g":3,"o":"https://a.co"}'.padEnd(320, '\0')],
    ['an escaped origin', pad('{"v":1,"g":3,"o":"https:\\/\\/a.co"}')],
    ['a quote in the origin', pad('{"v":1,"g":3,"o":"https://a\\"b.co"}')],
    ['a backslash in the origin', pad('{"v":1,"g":3,"o":"https://a\\\\b.co"}')],
    ['a space in the origin', pad('{"v":1,"g":3,"o":"https://a b.co"}')],
    ['a non-ASCII origin', pad('{"v":1,"g":3,"o":"https://bücher.example"}')],
    ['an escaped non-ASCII origin', pad('{"v":1,"g":3,"o":"https://b\\u00fccher.example"}')],
    ['an ftp origin', pad('{"v":1,"g":3,"o":"ftp://x"}')],
    ['an origin with no scheme', pad('{"v":1,"g":3,"o":"example.com"}')],
    ['a scheme and nothing after it', pad('{"v":1,"g":3,"o":"https://"}')],
    ['an origin of 268 bytes', pad(`{"v":1,"g":3,"o":"https://e${HOST_253}:65535"}`)],
    ['generation 1.5', pad('{"v":1,"g":1.5,"o":"https://a.co"}')],
    ['generation -1', pad('{"v":1,"g":-1,"o":"https://a.co"}')],
    ['version 2', pad('{"v":2,"g":3,"o":"https://a.co"}')],
    ['version as a string', pad('{"v":"1","g":3,"o":"https://a.co"}')],
    ['generation as a string', pad('{"v":1,"g":"3","o":"https://a.co"}')],
    ['generation in exponent form', pad('{"v":1,"g":3e0,"o":"https://a.co"}')],
    ['a negative zero generation', pad('{"v":1,"g":-0,"o":"https://a.co"}')],
    ['a generation past the largest', pad('{"v":1,"g":4294967296,"o":"https://a.co"}')],
    ['origin as a number', pad('{"v":1,"g":3,"o":1}')],
    ['a missing origin', pad('{"v":1,"g":3}')],
    ['an array', pad('[1,3,"https://a.co"]')],
    ['null', pad('null')],
    ['not JSON', pad('{"v":1,"g":3,"o":"https://a.co"')],
    ['all padding', ' '.repeat(320)],
  ])('refuses %s', (_name, plaintext) => {
    expect(decodeFundNote(plaintext)).toBeNull()
  })

  // The control for the list above: each case differs from this in one way.
  it('accepts the plaintext those cases are variations of', () => {
    expect(decodeFundNote(pad('{"v":1,"g":3,"o":"https://a.co"}'))).toEqual({
      origin: 'https://a.co',
      generation: 3,
    })
  })

  it('reads the longest origin and the largest generation the grammar allows', () => {
    expect(decodeFundNote(pad(`{"v":1,"g":4294967295,"o":"${LONGEST}"}`))).toEqual({
      origin: LONGEST,
      generation: 4294967295,
    })
  })

  // The reader checks the frozen grammar, never today's origin policy: a policy
  // that tightens later must not turn notes already on chain into garbage.
  it.each([
    ['http from a non-loopback host', 'http://example.com'],
    ['an upper-case host', 'https://APP.example.com'],
    ['an upper-case host, short', 'https://A.co'],
    ['a path', 'https://a.co/'],
  ])(
    'keeps reading a note whose origin has %s when the policy for new connects refuses it',
    (_name, origin) => {
      expect(canonicalConnectOrigin(origin)).not.toBe(origin)
      expect(() => encodeFundNote({ origin, generation: 3 })).toThrow(/connect: fund note/)
      expect(decodeFundNote(pad(`{"v":1,"g":3,"o":"${origin}"}`))).toEqual({
        origin,
        generation: 3,
      })
    },
  )
})

// What it guards: a note written today must open under every later version of
// this code, the codec and the age library. It is on chain forever, so if this
// fails the change is wrong, not the literal.
describe('fund note — frozen on-chain artefact', () => {
  const FROZEN_ROOT = hex.decode('03203d5a7794b1ceeb0825425f7c99b6d3f00d2a4764819ebbd8f5122f4c6986')
  const FROZEN_CARD = 'FIVCUKRKFIVCUKRKFIVCUKRKFIVCUKRKFIVCUKRKFIVCUKRKFIVM7352EQ'
  const FROZEN_NOTE =
    'YWdlLWVuY3J5cHRpb24ub3JnL3YxCi0+IFgyNTUxOSBsU1RBbDhBbWZBQ3FQMGtvclRlUlIzeFFBQkpLeGcrTnhPUHBETm13dVZNCkJYbTgxT1ZRczVyYWpqTzdpQ3J2WksvbVdzK1lqY0lhc0dQTlBMaGgxUzAKLT4gYWFkOnpzCnROVDlMd1BoWDVHeEs5MXJDSExZY3J2M0gyU1M1N3EyaHc4dWZBV3h3a1kKLS0tIGNNQXZ2S3JOb0RPYUxZdlBJaHR4Q29rZ0hMTlI3cjZqaHdGZll1Y252RncKTQ0m3saG1SMbj1L7iG/ChQHDyxdtgZIvmtFBi/GoDanMrc6FFLYLrKqz9ZX0egD+twyw7pa8J3VnYlZyPWXKoeY9LNIsCEQXmSzCWV5UAsmtwlfMhlruW1WjZc6bWXZoSjZbjERbgZA+6/4EiO8Gqovt6Wki/pmHEnJvDUADNuCgi+Tt8QeKJzg+GUumhm50w2VMVnuBy5EvDzHXat776VtMa0mb8uBX1xDGdk8dOa3lAA06rMK/710m4tWMuoBPT44zCQ4CGdCSL/3IKZlIKLm541AZ6eZasQIDnObZr2b4/rHQwcR0OYbW7BytiFyGnJ6D5ohbpwlKgJfYD/HmmMLeQZjdpVuFyvgYZz4PvMSFQAhipwnIPuJn5W3v8hl3zvGbWpt7YXRWyGGmZJlm2RlZA0eje3JIkpyKV2sduI3WpQvxDGrtXljTKPMFr0r8hFePiciDGjT5032hxjcZbg=='

  it('opens a note sealed by an earlier build', async () => {
    const identity = deriveAgeIdentityFromRootKey(FROZEN_ROOT, 'dek.connect.note')
    const codec = await createAgeCodec(identity, { aadTag: 'aad:zs' })
    expect(await openFundNote(base64.decode(FROZEN_NOTE), FROZEN_CARD, codec)).toEqual({
      origin: 'https://app.example.com',
      generation: 12345,
    })
  })

  it('is 574 bytes with an X25519 recipient and the aad:zs stanza', () => {
    const bytes = base64.decode(FROZEN_NOTE)
    expect(bytes).toHaveLength(574)
    const header = new TextDecoder('latin1').decode(bytes.subarray(0, 300))
    expect(header.startsWith('age-encryption.org/v1\n-> X25519 ')).toBe(true)
    expect(header).toContain('\n-> aad:zs\n')
  })
})

describe('sealFundNote and openFundNote', () => {
  it('round-trips through a real codec', async () => {
    const codec = await noteCodec()
    const note = { origin: 'https://app.example.com', generation: 2 }
    const sealed = await sealFundNote({ ...note, cardAddress: CARD }, codec)
    expect(await openFundNote(sealed, CARD, codec)).toEqual(note)
  })

  // The note's size must not tell a chain reader how long the origin is.
  it('seals the shortest and the longest note to the same 574 bytes', async () => {
    const codec = await noteCodec()
    const short = await sealFundNote({ origin: SHORTEST, generation: 0, cardAddress: CARD }, codec)
    const long = await sealFundNote(
      { origin: LONGEST, generation: MAX_CONNECT_GENERATION, cardAddress: CARD },
      codec,
    )
    expect(short).toHaveLength(574)
    expect(long).toHaveLength(574)
    expect(long.length).toBeLessThan(MAX_ALGORAND_NOTE_BYTES)
    expect(await openFundNote(long, CARD, codec)).toEqual({
      origin: LONGEST,
      generation: MAX_CONNECT_GENERATION,
    })
  })

  it('carries the aad:zs stanza', async () => {
    const codec = await noteCodec()
    const sealed = await sealFundNote({ origin: SHORTEST, generation: 0, cardAddress: CARD }, codec)
    expect(new TextDecoder().decode(sealed.subarray(0, 300))).toContain('\n-> aad:zs\n')
  })

  // Pins the AAD: a note sealed by hand under `connect:note:v1:<card>` opens.
  it('binds the note to connect:note:v1: and the card address', async () => {
    const codec = await noteCodec()
    const plaintext = encodeFundNote({ origin: SHORTEST, generation: 9 })
    const byHand = await codec.encrypt(
      plaintext,
      new TextEncoder().encode(`connect:note:v1:${CARD}`),
    )
    expect(await openFundNote(byHand, CARD, codec)).toEqual({ origin: SHORTEST, generation: 9 })
  })

  it('does not open for another card', async () => {
    const codec = await noteCodec()
    const sealed = await sealFundNote({ origin: SHORTEST, generation: 0, cardAddress: CARD }, codec)
    expect(await openFundNote(sealed, CARD, codec)).not.toBeNull()
    expect(await openFundNote(sealed, OTHER_CARD, codec)).toBeNull()
  })

  it('does not open under another identity', async () => {
    const sealed = await sealFundNote(
      { origin: SHORTEST, generation: 0, cardAddress: CARD },
      await noteCodec(),
    )
    expect(await openFundNote(sealed, CARD, await noteCodec(OTHER_ROOT))).toBeNull()
  })

  it('does not open under the default stanza tag, with the same identity', async () => {
    const sealed = await sealFundNote(
      { origin: SHORTEST, generation: 0, cardAddress: CARD },
      await noteCodec(),
    )
    expect(await openFundNote(sealed, CARD, await noteCodec(ROOT, {}))).toBeNull()
  })

  // Decrypting is not enough: what comes out must be a note.
  it('opens to null when the plaintext is not a note', async () => {
    const codec = await noteCodec()
    const aad = new TextEncoder().encode(`connect:note:v1:${CARD}`)
    const notANote = await codec.encrypt(pad('{"v":2,"g":0,"o":"https://a.co"}'), aad)
    expect(await openFundNote(notANote, CARD, codec)).toBeNull()
  })

  it('opens garbage to null', async () => {
    const codec = await noteCodec()
    expect(await openFundNote(new Uint8Array(574), CARD, codec)).toBeNull()
    expect(await openFundNote(new Uint8Array(0), CARD, codec)).toBeNull()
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
    await expect(
      sealFundNote({ origin: 'http://example.com', generation: 0, cardAddress: CARD }, codec),
    ).rejects.toThrow(/not canonical/)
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
    const sealing = sealFundNote({ origin: SHORTEST, generation: 0, cardAddress: CARD }, codec)
    if (throws) await expect(sealing).rejects.toThrow(/sealed fund note/)
    else expect(await sealing).toHaveLength(length)
  })
})
