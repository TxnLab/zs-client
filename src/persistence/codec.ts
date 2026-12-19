import { base64 } from '@scure/base'

import { decodeLegacyBase64 } from './legacy-base64.ts'

export interface EncryptionCodec {
  // Raw AGE bytes. IndexedDB structured-clones a Uint8Array natively, and
  // `encrypted` is neither a key path nor indexed, so nothing ever needed the
  // base64 this used to return; the boundaries whose external format IS base64
  // (mirror envelope, backup archive, localStorage, the sealed S3 credential)
  // encode at the boundary instead.
  encrypt(plaintext: string, aad: Uint8Array): Promise<Uint8Array>
  // Accepts both at-rest shapes forever. Records written before the codec
  // stopped base64-encoding its output are strings; records written after are
  // raw AGE bytes. A legacy string record legitimately survives in IDB until
  // something rewrites it, and a device can skip many releases, so this is a
  // permanent tolerance rather than a migration bridge.
  decrypt(ciphertext: string | Uint8Array, aad: Uint8Array): Promise<string>
}

/**
 * The single home for at-rest ciphertext tolerance. Every decrypt site reaches
 * the bytes through here, so the string/bytes branch exists once rather than as
 * a ternary at each of the eight call sites.
 *
 * Tolerance stops at exactly TWO shapes, and the third is rejected explicitly
 * rather than passed through: a record whose `encrypted` survived a plain
 * `JSON.stringify` is the object `{"0":222,"1":173,…}`, which carries no
 * recoverable ciphertext. Handing that to AGE fails anyway, but deep inside the
 * decrypter and with a message about the payload rather than the shape — and
 * every caller's per-record catch then reports it as an ordinary undecryptable
 * record. Failing here names the actual fault.
 */
export function toCiphertextBytes(v: string | Uint8Array): Uint8Array {
  if (typeof v === 'string') return base64.decode(v)
  if (ArrayBuffer.isView(v)) return v
  throw new TypeError('toCiphertextBytes: ciphertext is neither a string nor bytes')
}

/**
 * The write-side inverse, for the boundaries whose external format is fixed at
 * base64 (the mirror envelope and the backup archive). A string passes through
 * untouched rather than round-tripping: re-encoding cannot fail on a legacy
 * non-canonical blob, and canonicalising one silently would change bytes this
 * release promises not to change.
 */
export function toCiphertextBase64(v: string | Uint8Array): string {
  return typeof v === 'string' ? v : base64.encode(v)
}

/**
 * Ingress normalisation for records that arrive base64-shaped from outside —
 * a peer's mirror envelope, a backup archive — so those paths stop re-seeding
 * the legacy shape into a store that is otherwise converging on bytes.
 *
 * A string the canonical decoder rejects is kept VERBATIM rather than
 * refused. Normalisation is a storage optimisation, not a correctness gate:
 * the verbatim record fails closed at decrypt exactly as it did before, inside
 * the caller's per-record catch. Throwing here would instead escape the whole
 * pull pass (the scan cache only shields `openEnvelope` failures, so the same
 * file would wedge the mirror on every pass) or surface a bare decoder error
 * through the backup-restore UI in place of a `HistoryBackupError`.
 *
 * Returns the same object when there is nothing to do, so a byte-shaped record
 * is not copied.
 */
export function normalizeCiphertextForStorage<T extends { encrypted: string | Uint8Array }>(
  record: T,
): T {
  if (typeof record.encrypted !== 'string') return record
  let bytes: Uint8Array
  try {
    bytes = base64.decode(record.encrypted)
  } catch {
    return record
  }
  return { ...record, encrypted: bytes }
}

export function conversationAAD(id: string): Uint8Array {
  return new TextEncoder().encode(`conv:${id}`)
}

export function messageAAD(conversationId: string, id: string): Uint8Array {
  return new TextEncoder().encode(`msg:${conversationId}:${id}`)
}

/**
 * Test double for the AGE codec. Not encryption: the "ciphertext" is the
 * plaintext's own UTF-8, and a legacy string record is that UTF-8 in base64 —
 * the same two shapes the real codec accepts, so a suite written against this
 * exercises the same branches production takes. No production path uses it;
 * the legacy pre-profile databases it once wrote are read through
 * `legacy-base64.ts`.
 */
export function identityCodec(): EncryptionCodec {
  return {
    encrypt: async (plaintext) => new TextEncoder().encode(plaintext),
    // Both TextDecoder options exist to make the bytes branch agree with the
    // string branch beside it, which is the only thing that makes this a
    // faithful double:
    //
    //   `fatal` — the string branch throws URIError on bytes that are not
    //   valid UTF-8. A lenient decoder returns U+FFFD instead, so a foreign or
    //   truncated blob would read as a SUCCESSFUL decrypt of mojibake, where
    //   every caller treats a throw as "skip this record" and a return as
    //   "this is the plaintext".
    //
    //   `ignoreBOM` — TextDecoder strips a leading U+FEFF by default, while
    //   `atob`/`escape` preserves it. Without this the two branches are not
    //   the same function: a plaintext beginning with a BOM would come back a
    //   character shorter through the byte shape than through the string one.
    decrypt: async (ciphertext) =>
      typeof ciphertext === 'string'
        ? decodeLegacyBase64(ciphertext)
        : new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(ciphertext),
  }
}
