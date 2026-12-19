// @vitest-environment node
import { describe, it, expect } from 'vitest'
import algosdk from 'algosdk'
import { decryptSecret, deriveSessionMaterial, deriveWrapKey, encryptSecret } from './crypto'

// Fixed 32-byte PRF vector. Real PRF outputs are produced by the
// authenticator + RP-id + credential-id tuple; here we hardcode bytes
// to exercise the post-PRF pipeline without ever touching WebAuthn.
const PRF_VECTOR = new Uint8Array([
  0x01, 0x23, 0x45, 0x67, 0x89, 0xab, 0xcd, 0xef, 0x10, 0x32, 0x54, 0x76, 0x98, 0xba, 0xdc, 0xfe,
  0xde, 0xad, 0xbe, 0xef, 0xca, 0xfe, 0xba, 0xbe, 0xfe, 0xed, 0xfa, 0xce, 0x00, 0x11, 0x22, 0x33,
])

// A second, distinct 32-byte PRF vector for "wrong key" coverage.
const OTHER_PRF_VECTOR = new Uint8Array([
  0xff, 0xee, 0xdd, 0xcc, 0xbb, 0xaa, 0x99, 0x88, 0x77, 0x66, 0x55, 0x44, 0x33, 0x22, 0x11, 0x00,
  0x10, 0x20, 0x30, 0x40, 0x50, 0x60, 0x70, 0x80, 0x90, 0xa0, 0xb0, 0xc0, 0xd0, 0xe0, 0xf0, 0x0f,
])

describe('crypto (post-PRF pipeline)', () => {
  it('derives the wrap key deterministically from a given PRF output', async () => {
    const a = await deriveWrapKey(PRF_VECTOR)
    const b = await deriveWrapKey(PRF_VECTOR)
    const rawA = new Uint8Array(await crypto.subtle.exportKey('raw', a))
    const rawB = new Uint8Array(await crypto.subtle.exportKey('raw', b))
    expect(rawA).toEqual(rawB)
    expect(rawA.byteLength).toBe(32)
  })

  it('round-trips encrypt → decrypt for a known plaintext', async () => {
    const wrapKey = await deriveWrapKey(PRF_VECTOR)
    const { publicKey } = await deriveSessionMaterial(PRF_VECTOR)

    const plaintext = new TextEncoder().encode('hello, vault')
    const record = await encryptSecret(wrapKey, plaintext, publicKey)
    const recovered = await decryptSecret(wrapKey, record, publicKey)

    expect(recovered).toEqual(plaintext)
  })

  it('fails to decrypt when the wrap key is wrong', async () => {
    const wrapKey = await deriveWrapKey(PRF_VECTOR)
    const wrongKey = await deriveWrapKey(OTHER_PRF_VECTOR)
    const { publicKey } = await deriveSessionMaterial(PRF_VECTOR)

    const plaintext = new TextEncoder().encode('hello, vault')
    const record = await encryptSecret(wrapKey, plaintext, publicKey)

    await expect(decryptSecret(wrongKey, record, publicKey)).rejects.toThrow()
  })

  it('derives a stable Algorand address from a given PRF vector', async () => {
    const a = await deriveSessionMaterial(PRF_VECTOR)
    const b = await deriveSessionMaterial(PRF_VECTOR)

    expect(a.publicKey).toEqual(b.publicKey)

    const addressA = algosdk.encodeAddress(a.publicKey)
    const addressB = algosdk.encodeAddress(b.publicKey)
    expect(addressA).toBe(addressB)

    // And a different PRF vector produces a different address.
    const other = await deriveSessionMaterial(OTHER_PRF_VECTOR)
    expect(other.publicKey).not.toEqual(a.publicKey)
  })

  // Known-answer test for the BIP-39 64-byte pipeline. If this address
  // changes, the derivation has drifted — any drift orphans every existing
  // account, so the failure must be evaluated, not papered over.
  const PRF_VECTOR_LOCKED_ADDRESS = '2MIL6ZXXHPIA2RJRFOZTEBPKKDJZCCIAYSDILUDESP5VXN3NH3NKIU7LPU'

  it('locks the canonical address for PRF_VECTOR under the BIP-39 pipeline', async () => {
    const { publicKey } = await deriveSessionMaterial(PRF_VECTOR)
    expect(algosdk.encodeAddress(publicKey)).toBe(PRF_VECTOR_LOCKED_ADDRESS)
  })
})
