// Cross-impl framing guard against the Go-sealed fixture shipped with
// @txnlab/zs-proto. Sibling of vectors.test.ts: that one pins the canonical
// BYTES the package computes, this one pins the FRAMING it can read.
//
// Why it exists. vectors.json pins the AAD bytes for all five variants, but not
// the framing that carries them — base64(nonce || ciphertext) for stream frames
// and sealed headers, the {nonce, ciphertext} ResponseEnvelope JSON, and the
// age-wrapped K_response in X-Zs-Response-Key. Inside proto/ts every decrypt
// assertion was fed by that package's own ResponseSealer, so both halves of the
// round trip moved together: swapping the sealer to emit ciphertext||nonce and
// the opener to read it back that way passed the entire suite while diverging
// from the Go node. sealed_vectors.json is sealed by the real Go ResponseSealer,
// so opening it here proves the published build agrees with what a node emits.
//
// This runs against the PUBLISHED package, not proto/ts source — the same reason
// vectors.test.ts exists. A build-config or exports-map change that broke the
// shipped artifact would pass proto/ts's suite and fail here.
//
// These are the openers the SDK drives on every request, so a failure here
// means live responses would not decrypt. Fix the divergence — do
// not regenerate the fixture to make it pass.

import {
  decryptBody,
  decryptSSEDataValue,
  openSealedHeader,
  unwrapResponseKey,
} from '@txnlab/zs-proto'
import sealed from '@txnlab/zs-proto/testdata/sealed_vectors.json'
import { describe, expect, it } from 'vitest'

function hexToBytes(s: string): Uint8Array {
  const out = new Uint8Array(s.length / 2)
  for (let i = 0; i < out.length; i++) {
    out[i] = Number.parseInt(s.slice(i * 2, i * 2 + 2), 16)
  }
  return out
}

const key = hexToBytes(sealed.response_key_hex)
const enc = new TextEncoder()

describe('cross-impl framing parity with @txnlab/zs-proto sealed_vectors.json', () => {
  it('is the schema this test expects', () => {
    expect(sealed.version).toBe(1)
    expect(key.length).toBe(32)
    expect(sealed.frames.length).toBeGreaterThan(0)
    expect(sealed.headers.length).toBeGreaterThan(0)
  })

  it('unwraps the age-wrapped response key the Go sealer produced', async () => {
    const got = await unwrapResponseKey(sealed.wrapped_key_b64, {
      secret: sealed.age_identity,
      recipient: sealed.age_recipient,
    })
    expect(got).toEqual(key)
  })

  it('opens the non-streaming body envelope the Go sealer produced', () => {
    const got = decryptBody(
      enc.encode(sealed.body_envelope_json),
      key,
      sealed.tx_id,
      sealed.ticket_id,
    )
    expect(got).toEqual(hexToBytes(sealed.body_plaintext_hex))
  })

  for (const f of sealed.frames) {
    it(`opens stream frame ${f.index} at its committed index`, () => {
      const got = decryptSSEDataValue(f.data_b64, key, sealed.tx_id, sealed.ticket_id, f.index)
      expect(got).toEqual(hexToBytes(f.plaintext_hex))
    })

    // frame_index is AAD-bound: the same bytes must not open one index over.
    // Without this a fixture whose indices were all 0 would still pass above.
    it(`refuses stream frame ${f.index} at index ${f.index + 1}`, () => {
      expect(() =>
        decryptSSEDataValue(f.data_b64, key, sealed.tx_id, sealed.ticket_id, f.index + 1),
      ).toThrow(/aead open/)
    })
  }

  for (const h of sealed.headers) {
    it(`opens the ${h.name} sealed header the Go sealer produced`, () => {
      const got = openSealedHeader(h.value_b64, key, sealed.tx_id, sealed.ticket_id, h.name)
      expect(got).toEqual(hexToBytes(h.plaintext_hex))
    })

    // The name is AAD-bound — that is what stops a receipt ciphertext being
    // replayed as a settle group.
    it(`refuses the ${h.name} sealed header under the other name`, () => {
      const other = sealed.headers.find((o) => o.name !== h.name)
      expect(other).toBeDefined()
      expect(() =>
        openSealedHeader(h.value_b64, key, sealed.tx_id, sealed.ticket_id, other!.name),
      ).toThrow(/aead open/)
    })
  }
})
