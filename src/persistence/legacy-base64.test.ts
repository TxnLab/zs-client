import { describe, expect, it } from 'vitest'

import { decodeLegacyBase64, encodeLegacyBase64 } from './legacy-base64.ts'

describe('legacy-base64 — the retired keyless at-rest encoding', () => {
  it('round-trips ASCII and unicode', () => {
    for (const input of ['hello world', 'café — 日本語 — 🎉', '']) {
      expect(decodeLegacyBase64(encodeLegacyBase64(input))).toBe(input)
    }
  })

  // A blob in the exact form the legacy unprefixed databases hold, checked in
  // verbatim. Every other test here encodes and decodes in one process, so
  // all of them pass against a pair that drifted together — to `@scure/base`,
  // to URL-safe alphabet, to unpadded — while every real legacy row stopped
  // migrating. Regenerating this constant to make a failing test pass is
  // always wrong.
  it('decodes a row written by the original identity stub', () => {
    const FROZEN = 'Y2Fmw6kg4oCUIOaXpeacrOiqniDigJQg8J+OiQ=='
    expect(decodeLegacyBase64(FROZEN)).toBe('café — 日本語 — 🎉')
    expect(encodeLegacyBase64('café — 日本語 — 🎉')).toBe(FROZEN)
  })

  // `atob`/`escape` keeps a leading U+FEFF; a TextDecoder-based rewrite would
  // silently drop it and migrate a shorter plaintext.
  it('preserves a leading BOM', () => {
    const input = '\uFEFFhello'
    expect(decodeLegacyBase64(encodeLegacyBase64(input))).toBe(input)
  })

  // Both failures are load-bearing for `migrateLegacyHistory`: a throw is a
  // failed record and a kept legacy DB, while a lenient decode would migrate
  // U+FFFD mojibake and report success. `//5B` is valid base64 of bytes that
  // are not UTF-8.
  // The lenient `atob` dialect is the reason this pair exists apart from the
  // strict codec helpers; pinned so a "tidy" swap to `@scure/base` shows up.
  it('keeps atob\u2019s leniency toward whitespace', () => {
    expect(decodeLegacyBase64('aGVs\nbG8=')).toBe('hello')
    expect(decodeLegacyBase64(' aGVsbG8= ')).toBe('hello')
  })

  it('fails closed on non-base64 and on invalid UTF-8', () => {
    expect(() => decodeLegacyBase64('!!!not-base64!!!')).toThrow()
    expect(() => decodeLegacyBase64('//5B')).toThrow(URIError)
  })
})
