/**
 * Canonical hex / base64 encoding helpers for zs-client.
 *
 * One source of truth for byte<->string encoding. This matters most next to
 * key material and receipt/escrow verification, where a divergent hex encoder
 * could silently corrupt a signature or body-hash comparison, so auth/crypto,
 * auth/webauthn and algorand/escrow import it rather than rolling their own.
 *
 * Hex delegates to @noble/hashes — already the project's canonical hashing
 * dependency. `bytesToHex` / `hexToBytes` are byte-for-byte identical to the
 * encoders they replace (verified over random vectors), and `hexToBytes` is
 * additionally input-validated (throws on odd length / non-hex) rather than
 * silently producing NaN bytes.
 *
 * base64 keeps the binary-string btoa/atob implementation the stream pipeline
 * has always used, moved here verbatim. It is preserved (rather than swapped
 * for @scure/base) so AEAD frame decoding and the receipt/ticket verification
 * paths that round-trip through it stay byte-for-byte unchanged, including the
 * lenient atob error behavior. btoa/atob are available in both Node 20+ and
 * browsers.
 */

export { bytesToHex as toHex, hexToBytes } from '@noble/hashes/utils.js'

export function base64Encode(bytes: Uint8Array): string {
  let s = ''
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i])
  return btoa(s)
}

export function base64Decode(s: string): Uint8Array {
  const raw = atob(s)
  const bytes = new Uint8Array(raw.length)
  for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i)
  return bytes
}
