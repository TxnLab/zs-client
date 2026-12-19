/**
 * Real at-rest content codec — the `dek.content` AGE codec that replaces the
 * `identityCodec()` base64 stub. Constructed once per authenticated session
 * from a worker-derived AGE identity string (NOT the rootKey: the rootKey
 * stays sealed in the SharedWorker and never crosses the port; only the
 * derived, purpose-bound identity does).
 *
 * Associated data binds via the **Strategy A** custom AGE header stanza
 * validated by the spike: a tiny custom Recipient emits an `aad:hayai`
 * stanza containing SHA-256(aad); the corresponding custom Identity rejects
 * any decrypt whose stanza is missing, duplicated, or mismatched. AGE's
 * header MAC (computed with the file key) already covers every stanza, so
 * tampering with the AAD stanza invalidates the MAC. The at-rest payload is
 * the raw AGE bytes, stored in IndexedDB as-is.
 *
 * `decrypt` accepts either at-rest shape via `toCiphertextBytes`: records
 * written before `encrypt` stopped base64-encoding are strings, permanently.
 */
import { sha256 } from '@noble/hashes/sha2.js'
import {
  Decrypter,
  Encrypter,
  Stanza,
  identityToRecipient,
  type Identity,
  type Recipient,
} from 'age-encryption'

import { toCiphertextBytes, type EncryptionCodec } from './codec'

// Every at-rest record ever written carries this tag, so it stays the default
// forever; a new kind of ciphertext picks its own through `aadTag`.
const DEFAULT_AAD_STANZA_TAG = 'aad:hayai'

class AADStanzaRecipient implements Recipient {
  constructor(
    private readonly tag: string,
    private readonly aadHash: Uint8Array,
  ) {}
  wrapFileKey(_fileKey: Uint8Array): Stanza[] {
    return [new Stanza([this.tag], this.aadHash)]
  }
}

class AADStanzaVerifier implements Identity {
  constructor(
    private readonly tag: string,
    private readonly expectedHash: Uint8Array,
  ) {}
  unwrapFileKey(stanzas: Stanza[]): Uint8Array | null {
    const matched = stanzas.filter((s) => s.args[0] === this.tag)
    if (matched.length === 0) throw new Error('age-codec: missing AAD stanza')
    if (matched.length > 1) throw new Error('age-codec: multiple AAD stanzas')
    const body = matched[0].body
    if (body.length !== this.expectedHash.length) {
      throw new Error('age-codec: AAD stanza length mismatch')
    }
    let diff = 0
    for (let i = 0; i < body.length; i++) diff |= body[i] ^ this.expectedHash[i]
    if (diff !== 0) throw new Error('age-codec: AAD mismatch')
    // File-key unwrap is the X25519 identity's job.
    return null
  }
}

/**
 * Build a content codec backed by a derived AGE identity. The recipient
 * string is precomputed once so encrypt() doesn't repeat the identity →
 * recipient conversion per record.
 *
 * `aadTag` names the AAD stanza. A codec only opens ciphertext carrying its
 * own tag, since the verifier finds no stanza under any other.
 */
export async function createAgeCodec(
  identity: string,
  options?: { aadTag?: string },
): Promise<EncryptionCodec> {
  const tag = options?.aadTag ?? DEFAULT_AAD_STANZA_TAG
  const recipient = await identityToRecipient(identity)
  return {
    async encrypt(plaintext, aad) {
      const enc = new Encrypter()
      enc.addRecipient(recipient)
      enc.addRecipient(new AADStanzaRecipient(tag, sha256(aad)))
      return enc.encrypt(plaintext)
    },
    async decrypt(ciphertext, aad) {
      const bytes = toCiphertextBytes(ciphertext)
      const dec = new Decrypter()
      dec.addIdentity(new AADStanzaVerifier(tag, sha256(aad)))
      dec.addIdentity(identity)
      const plaintext = await dec.decrypt(bytes)
      return new TextDecoder().decode(plaintext)
    },
  }
}
