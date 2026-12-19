/**
 * The retired pre-profile at-rest encoding: keyless base64 of the plaintext's
 * UTF-8, as `btoa(unescape(encodeURIComponent(s)))` wrote it. It survives as
 * the string branch of the `identityCodec()` test double.
 *
 * `atob` rather than the strict `@scure/base` dialect, because the rows were
 * written by `btoa`. Its failure modes are what the double relies on: `atob`
 * throws on non-base64 and `decodeURIComponent` throws `URIError` on invalid
 * UTF-8, where a lenient decode would return U+FFFD.
 */
export function encodeLegacyBase64(plaintext: string): string {
  return btoa(unescape(encodeURIComponent(plaintext)))
}

export function decodeLegacyBase64(encoded: string): string {
  return decodeURIComponent(escape(atob(encoded)))
}
