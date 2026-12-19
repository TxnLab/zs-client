/**
 * Wrap-key derivation, AES-GCM AEAD, and PRF → XHD session material.
 *
 * Wrap key: HKDF-SHA-256(IKM = PRF output, salt = 'prf-session-key-wrap-v1',
 * info = 'aes-gcm-256') -> 32 bytes, imported into WebCrypto as AES-GCM.
 *
 * Session material = the XHD rootKey derived from the PRF output via
 * `fromSeed`. This is the same deterministic path prf-browser uses, so the
 * resulting Algorand address is the user's stable account — one address per
 * passkey, stable across cold and warm starts, stable across revocation.
 *
 * The wrap key is used to protect the rootKey at rest in IndexedDB. Both are
 * derived from the same PRF output with domain-separated HKDF labels; the
 * ciphertext-at-rest is therefore useless to an attacker with disk access
 * who doesn't have the authenticator.
 */

import { xhdRootFromEntropy } from '@txnlab/zerosignal/accounts/xhd'

import { toHex } from '../lib/encoding.ts'

const WRAP_SALT = new TextEncoder().encode('prf-session-key-wrap-v1')
const WRAP_INFO = new TextEncoder().encode('aes-gcm-256')
const AAD_PREFIX = new TextEncoder().encode('prf-session-v1')

export interface SessionMaterial {
  rootKey: Uint8Array // XHD extended root key from fromSeed()
  publicKey: Uint8Array // 32-byte ed25519 pubkey for KeyContext.Address 0,0
}

export interface EncryptedSecret {
  ciphertext: Uint8Array
  nonce: Uint8Array
  aad: Uint8Array
}

export async function wrapKeyFingerprint(wrapKey: CryptoKey): Promise<string> {
  const raw = await crypto.subtle.exportKey('raw', wrapKey)
  const digest = await crypto.subtle.digest('SHA-256', raw)
  return toHex(new Uint8Array(digest).slice(0, 4))
}

export async function deriveWrapKey(prfOutput: Uint8Array): Promise<CryptoKey> {
  const ikm = await crypto.subtle.importKey('raw', prfOutput as BufferSource, 'HKDF', false, [
    'deriveBits',
  ])

  const bits = await crypto.subtle.deriveBits(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: WRAP_SALT as BufferSource,
      info: WRAP_INFO as BufferSource,
    },
    ikm,
    256,
  )

  return crypto.subtle.importKey('raw', bits, { name: 'AES-GCM', length: 256 }, true, [
    'encrypt',
    'decrypt',
  ])
}

/**
 * PRF output → (rootKey, publicKey). The publicKey is derived for
 * KeyContext.Address account 0 key 0 (stable Algorand account).
 *
 * Pipeline (canonical onboarding, BIP-39 64-byte seed):
 *   prfOutput (32B) → entropyToMnemonic → 24-word phrase
 *                  → mnemonicToSeedSync (PBKDF2-HMAC-SHA512, 2048 iters,
 *                    empty passphrase) → 64-byte seed
 *                  → fromSeed → XHD rootKey
 *                  → keyGen(Address, 0, 0) → publicKey
 *
 * The 24-word phrase encodes the same 32 PRF bytes losslessly, so importing
 * it into an ARC-52-aware wallet reconstructs the same XHD address. The
 * pipeline is the SDK's xhdRootFromEntropy, pinned to Go's keystore.
 */
export async function deriveSessionMaterial(prfOutput: Uint8Array): Promise<SessionMaterial> {
  if (prfOutput.length !== 32) {
    throw new Error(`Expected 32 bytes of PRF output, got ${prfOutput.length}`)
  }
  const { rootKey, publicKey } = await xhdRootFromEntropy(prfOutput)
  return { rootKey, publicKey }
}

function buildAad(publicKey: Uint8Array): Uint8Array {
  const aad = new Uint8Array(AAD_PREFIX.length + publicKey.length)
  aad.set(AAD_PREFIX, 0)
  aad.set(publicKey, AAD_PREFIX.length)
  return aad
}

export async function encryptSecret(
  wrapKey: CryptoKey,
  material: Uint8Array,
  publicKey: Uint8Array,
): Promise<EncryptedSecret> {
  const nonce = crypto.getRandomValues(new Uint8Array(12))
  const aad = buildAad(publicKey)

  const ciphertext = await crypto.subtle.encrypt(
    {
      name: 'AES-GCM',
      iv: nonce as BufferSource,
      additionalData: aad as BufferSource,
    },
    wrapKey,
    material as BufferSource,
  )

  return { ciphertext: new Uint8Array(ciphertext), nonce, aad }
}

export async function decryptSecret(
  wrapKey: CryptoKey,
  record: EncryptedSecret,
  expectedPublicKey: Uint8Array,
): Promise<Uint8Array> {
  const expectedAad = buildAad(expectedPublicKey)
  if (!bytesEqual(record.aad, expectedAad)) {
    throw new Error('AAD mismatch: ciphertext does not bind to this public key')
  }

  const plaintext = await crypto.subtle.decrypt(
    {
      name: 'AES-GCM',
      iv: record.nonce as BufferSource,
      additionalData: record.aad as BufferSource,
    },
    wrapKey,
    record.ciphertext as BufferSource,
  )

  return new Uint8Array(plaintext)
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i++) diff |= a[i]! ^ b[i]!
  return diff === 0
}
