// Cross-impl byte-parity guard against the Go-generated fixture shipped
// with @txnlab/zs-proto. If a future package upgrade ever changes
// canonical encoding without a corresponding vectors.json regeneration,
// this test fails loud.

import {
  buildBodyAAD,
  buildFrameAAD,
  commitResponseKey,
  computeAdmissionTag,
  receiptCanonicalBytes,
  receiptSigDigest,
  ticketCanonicalBytes,
  ticketSigDigest,
  bodyHashOfBody,
  bodyHashFromFrames,
  type Ticket,
  type UsageReceipt,
} from '@txnlab/zs-proto'
import vectors from '@txnlab/zs-proto/testdata/vectors.json'
import { describe, expect, it } from 'vitest'

function bytesToHex(b: Uint8Array): string {
  let s = ''
  for (let i = 0; i < b.length; i++) s += b[i].toString(16).padStart(2, '0')
  return s
}

function hexToBytes(s: string): Uint8Array {
  const out = new Uint8Array(s.length / 2)
  for (let i = 0; i < out.length; i++) {
    out[i] = Number.parseInt(s.slice(i * 2, i * 2 + 2), 16)
  }
  return out
}

describe('cross-impl byte parity with @txnlab/zs-proto vectors.json', () => {
  it('ticket canonical bytes match the Go-generated fixture', () => {
    const t = vectors.ticket.value as Ticket
    expect(bytesToHex(ticketCanonicalBytes(t))).toBe(vectors.ticket.canonical_bytes_hex)
  })

  it('ticket sig digest matches the Go-generated fixture', () => {
    const t = vectors.ticket.value as Ticket
    expect(bytesToHex(ticketSigDigest(t))).toBe(vectors.ticket.sig_digest_hex)
  })

  it('receipt canonical bytes match the Go-generated fixture', () => {
    const r = vectors.receipt.value as UsageReceipt
    expect(bytesToHex(receiptCanonicalBytes(r))).toBe(vectors.receipt.canonical_bytes_hex)
  })

  it('receipt sig digest matches the Go-generated fixture', () => {
    const r = vectors.receipt.value as UsageReceipt
    expect(bytesToHex(receiptSigDigest(r))).toBe(vectors.receipt.sig_digest_hex)
  })

  it('body AAD (with ticket_id) matches the fixture', () => {
    const v = vectors.aad_body_with_ticket
    expect(bytesToHex(buildBodyAAD(v.tx_id, v.ticket_id))).toBe(v.expected_hex)
  })

  it('body AAD (empty ticket_id) matches the fixture', () => {
    const v = vectors.aad_body_no_ticket
    expect(bytesToHex(buildBodyAAD(v.tx_id, v.ticket_id))).toBe(v.expected_hex)
  })

  it('frame AAD matches the fixture', () => {
    const v = vectors.aad_frame
    expect(bytesToHex(buildFrameAAD(v.tx_id, v.ticket_id, v.frame_index))).toBe(v.expected_hex)
  })

  it('admission tag matches the fixture', () => {
    const v = vectors.admission_tag
    const tag = computeAdmissionTag(
      hexToBytes(v.k_hex),
      v.ticket_id,
      v.tx_id,
      hexToBytes(v.body_hex),
    )
    expect(bytesToHex(tag)).toBe(v.expected_hex)
  })

  it('body hash (single) matches the fixture', () => {
    const v = vectors.body_hash_single
    expect(bytesToHex(bodyHashOfBody(hexToBytes(v.body_hex)))).toBe(v.expected_hex)
  })

  it('body hash (frames) matches the fixture', () => {
    const v = vectors.body_hash_frames
    const frames = v.frames_hex.map(hexToBytes)
    expect(bytesToHex(bodyHashFromFrames(frames))).toBe(v.expected_hex)
  })

  it('commit_response_key matches the fixture', () => {
    const v = vectors.commit_response_key
    expect(bytesToHex(commitResponseKey(hexToBytes(v.k_hex)))).toBe(v.expected_hex)
  })
})
