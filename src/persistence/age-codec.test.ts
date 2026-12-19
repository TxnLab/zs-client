import { base64 } from '@scure/base'
import { describe, expect, it } from 'vitest'

import { deriveAgeIdentityFromRootKey } from '../auth/age-identity'
import { conversationAAD, messageAAD } from './codec'
import { diagnosticsAAD } from '../diagnostics/idb-storage'
import { createAgeCodec } from './age-codec'
import { sha256 } from '@noble/hashes/sha2.js'
import { Encrypter, Stanza, identityToRecipient, type Recipient } from 'age-encryption'

// Deterministic rootKey for tests — stands in for the SharedWorker-held
// PRF-derived secret. The codec under test must NEVER touch a real
// rootKey directly: tests use it only to obtain a derived AGE identity
// via the same helper the worker calls.
const TEST_ROOT_KEY = new Uint8Array(Array.from({ length: 32 }, (_, i) => (i * 7 + 0x11) & 0xff))
const OTHER_ROOT_KEY = new Uint8Array(Array.from({ length: 32 }, (_, i) => (i * 13 + 0x55) & 0xff))

async function makeCodec(rootKey: Uint8Array = TEST_ROOT_KEY, info = 'dek.content') {
  const identity = deriveAgeIdentityFromRootKey(rootKey, info)
  return createAgeCodec(identity)
}

describe('age-codec — round-trip across persistence consumers', () => {
  it('round-trips a ConversationRecord priv blob', async () => {
    const codec = await makeCodec()
    const priv = {
      title: 'Coffee shop in Tokyo',
      systemPrompt: 'You are a helpful assistant.',
      developerContext: 'User prefers terse answers.',
    }
    const aad = conversationAAD('conv-001')
    const ct = await codec.encrypt(JSON.stringify(priv), aad)
    const pt = await codec.decrypt(ct, aad)
    expect(JSON.parse(pt)).toEqual(priv)
  })

  it('round-trips a MessageRecord priv blob with bigint-free fields', async () => {
    const codec = await makeCodec()
    // The on-disk priv blob is the JSON.stringify'd shape from
    // src/persistence/index.ts#encryptMessage — items, microUsdcCharged,
    // proxyCost, usageTokens, contextTokens, optional compaction flags.
    const priv = {
      items: [
        { type: 'text', text: 'Hello', annotations: [] },
        {
          type: 'tool_use',
          tool: 'image_generation',
          status: 'completed',
        },
      ],
      microUsdcCharged: 1234,
      proxyCost: { total: '1234', model: 'gpt-5' },
      usageTokens: 512,
      contextTokens: 1024,
      compactionAnchor: true,
    }
    const aad = messageAAD('conv-001', 'msg-007')
    const ct = await codec.encrypt(JSON.stringify(priv), aad)
    expect(JSON.parse(await codec.decrypt(ct, aad))).toEqual(priv)
  })

  it('round-trips a diagnostics request-history record shape', async () => {
    const codec = await makeCodec()
    // DiagnosticRecord shape mirrored from the hybrid-store + redactor
    // surface — id + capturedAt + a small request snapshot. The hybrid
    // store JSON.stringify's the full record before encrypt.
    const record = {
      id: 'turn-2026-06-01-001',
      capturedAt: 1717200000123,
      request: {
        method: 'POST',
        url: 'https://node.example/v1/responses',
        headers: { accept: 'text/event-stream' },
        bodyPreview: '{"model":"gpt-5","input":"hello"}',
      },
      responseEvents: [
        { t: 0, kind: 'open' },
        { t: 12, kind: 'frame', size: 42 },
        { t: 80, kind: 'close' },
      ],
    }
    const aad = diagnosticsAAD('request-history', record.id)
    const ct = await codec.encrypt(JSON.stringify(record), aad)
    expect(JSON.parse(await codec.decrypt(ct, aad))).toEqual(record)
  })

  it('round-trips a diagnostics journal-event record shape', async () => {
    const codec = await makeCodec()
    const event = {
      id: 'evt-42',
      capturedAt: 1717200001456,
      category: 'watchdog',
      type: 'watchdog:mid-stream-fire',
      conversationId: 'conv-001',
      payload: { phase: 'mid-stream', thresholdMs: 30000 },
    }
    const aad = diagnosticsAAD('journal', event.id)
    const ct = await codec.encrypt(JSON.stringify(event), aad)
    expect(JSON.parse(await codec.decrypt(ct, aad))).toEqual(event)
  })

  it('rejects decrypt under a different AAD (wrong record id)', async () => {
    const codec = await makeCodec()
    const aad = conversationAAD('conv-001')
    const ct = await codec.encrypt(JSON.stringify({ title: 'x' }), aad)
    await expect(codec.decrypt(ct, conversationAAD('conv-other'))).rejects.toThrow()
  })

  it('rejects decrypt across purposes (different info string)', async () => {
    const contentCodec = await makeCodec(TEST_ROOT_KEY, 'dek.content')
    const otherCodec = await makeCodec(TEST_ROOT_KEY, 'dek.search_index')
    const aad = messageAAD('conv-001', 'msg-001')
    const ct = await contentCodec.encrypt('payload', aad)
    await expect(otherCodec.decrypt(ct, aad)).rejects.toThrow()
  })

  it('rejects decrypt across profiles (different rootKey)', async () => {
    const profileA = await makeCodec(TEST_ROOT_KEY)
    const profileB = await makeCodec(OTHER_ROOT_KEY)
    const aad = conversationAAD('conv-shared-id')
    const ct = await profileA.encrypt('profile-A only', aad)
    await expect(profileB.decrypt(ct, aad)).rejects.toThrow()
  })

  it('produces ciphertext distinct from the plaintext (real AEAD, not base64)', async () => {
    const codec = await makeCodec()
    const aad = conversationAAD('conv-x')
    const ct = await codec.encrypt('not base64', aad)
    expect(ct).not.toContain('not base64')
  })
})

describe('deriveAgeIdentityFromRootKey', () => {
  it('is deterministic for the same rootKey + info', () => {
    const a = deriveAgeIdentityFromRootKey(TEST_ROOT_KEY, 'dek.content')
    const b = deriveAgeIdentityFromRootKey(TEST_ROOT_KEY, 'dek.content')
    expect(a).toBe(b)
    expect(a.startsWith('AGE-SECRET-KEY-1')).toBe(true)
  })

  it('produces different identities for different info strings', () => {
    const a = deriveAgeIdentityFromRootKey(TEST_ROOT_KEY, 'dek.content')
    const b = deriveAgeIdentityFromRootKey(TEST_ROOT_KEY, 'dek.search_index')
    expect(a).not.toBe(b)
  })

  it('produces different identities for different rootKeys', () => {
    const a = deriveAgeIdentityFromRootKey(TEST_ROOT_KEY, 'dek.content')
    const b = deriveAgeIdentityFromRootKey(OTHER_ROOT_KEY, 'dek.content')
    expect(a).not.toBe(b)
  })
})

// The at-rest bytes migration
// lives or dies on these two properties, and until now this suite pinned
// neither: deleting the byte tolerance outright, or flipping `encrypt` to emit
// bytes early, both passed every test in this file. They were caught only by
// downstream suites that happen to import the codec — so the guarantee moved
// out of the module that makes it.
describe('age-codec — at-rest ciphertext shape', () => {
  const aad = conversationAAD('conv-shape')

  // The write flip. `ArrayBuffer.isView`, not `toBeInstanceOf(Uint8Array)`:
  // under jsdom a typed array can come from another realm. The AGE magic pins
  // that these are the ciphertext itself and not some other encoding of it —
  // a base64 string, a stringified byte object — which "is bytes" alone would
  // not distinguish from a wrapper around the old shape.
  it('encrypt returns raw AGE bytes', async () => {
    const codec = await makeCodec()
    const ct = await codec.encrypt('now bytes', aad)
    expect(ArrayBuffer.isView(ct)).toBe(true)
    expect(new TextDecoder().decode(ct.subarray(0, 22))).toBe('age-encryption.org/v1\n')
    expect(await codec.decrypt(ct, aad)).toBe('now bytes')
  })

  // One Encrypter per call: a reused one accumulates recipients, so the second
  // ciphertext would carry a duplicated AAD stanza — which the verifier rejects.
  it('seals each record with its own encrypter', async () => {
    const codec = await makeCodec()
    await codec.encrypt('first', aad)
    const second = await codec.encrypt('second', aad)
    const header = new TextDecoder().decode(second.subarray(0, 400))
    expect(header.split('aad:hayai')).toHaveLength(2)
    expect(await codec.decrypt(second, aad)).toBe('second')
  })

  // What every record written before the flip looks like, permanently.
  it('decrypts the legacy string shape identically', async () => {
    const codec = await makeCodec()
    const asString = base64.encode(await codec.encrypt('{"title":"legacy"}', aad))
    expect(await codec.decrypt(asString, aad)).toBe('{"title":"legacy"}')
  })

  it('still binds the AAD in both shapes', async () => {
    const codec = await makeCodec()
    const asBytes = await codec.encrypt('secret', aad)
    // The positive half is what makes the negative half mean something: a bare
    // `rejects.toThrow()` alone passes against a codec that rejects ALL input.
    await expect(codec.decrypt(asBytes, aad)).resolves.toBe('secret')
    await expect(codec.decrypt(asBytes, messageAAD('c', 'm'))).rejects.toThrow(/AAD/i)
    await expect(codec.decrypt(base64.encode(asBytes), aad)).resolves.toBe('secret')
    await expect(codec.decrypt(base64.encode(asBytes), messageAAD('c', 'm'))).rejects.toThrow(
      /AAD/i,
    )
  })
})

// A blob captured from a build that shipped, checked in verbatim. Every other
// test in this file encrypts and decrypts in the same process, so all of them
// pass just as happily against a codec whose WIRE FORMAT has silently changed —
// the AGE header's `aad:hayai` stanza tag, the AAD string, the base64 alphabet.
// Each of those is a persisted-format constant: renaming one orphans every
// record every user already has, and only a frozen artefact can notice.
//
// Regenerating this constant to make a failing test pass is therefore ALWAYS
// wrong. A failure here means existing at-rest data has just become
// undecryptable, which is the one outcome this whole migration exists to avoid.
const FROZEN =
  'YWdlLWVuY3J5cHRpb24ub3JnL3YxCi0+IFgyNTUxOSBVUkp5cSs2d0RYdXV5UFA4U3pQY2JJalZ3U3VXWExsSFFGSGYxTldPK0FVCi95ZFlzU0YyWlJIVDkxWFhmOEpVV2dBYTlOeGlJSU9zTS9NNHBOS25BT0UKLT4gYWFkOmhheWFpCmhTYUxlZjh4K0xnQjJkb1hFREE1SnlDSjZaVmZKTWw3VHU5cE9leTVjM1kKLS0tIGp2Y3gyUXQ3bUx4dHVvQ1V2eERtZDZEajZsbGM4d3RFOXdUY3gvVW9SSkUKMwDe57c5Te0aTEpjPbAq0yuMBpuMMoQm/N+DRBUh2HgVjatMN3ZtlqlkxWLXE6Tj7a0='

describe('age-codec — frozen at-rest artefact', () => {
  it('decrypts a record sealed by an earlier build', async () => {
    const codec = await makeCodec()
    expect(await codec.decrypt(FROZEN, conversationAAD('frozen-1'))).toBe('{"title":"frozen"}')
  })

  // The same artefact in the shape the write flip will store, which is what a
  // rolled-back build has to keep reading.
  it('decrypts that artefact byte-shaped as well', async () => {
    const codec = await makeCodec()
    const bytes = base64.decode(FROZEN)
    expect(await codec.decrypt(bytes, conversationAAD('frozen-1'))).toBe('{"title":"frozen"}')
  })

  // `codec.test.ts` pins view-preservation inside `toCiphertextBytes`; this
  // pins that the codec actually goes THROUGH it. A backend read can hand back
  // a Uint8Array that is a view into a larger buffer (a Node Buffer is one),
  // and a call site that reimplemented the branch as `new Uint8Array(ct.buffer)`
  // would decrypt the surrounding pool bytes and fail into the caller's silent
  // per-record catch.
  // Pins that this codec ROUTES THROUGH `toCiphertextBytes` rather than
  // reimplementing the branch. Inlining the ternary keeps both shapes working
  // and the third still failing — but the failure moves inside the AGE
  // decrypter, so "one home for at-rest tolerance" would hold only by
  // convention. Matching the guard's own message is what makes it structural.
  it('rejects a non-ciphertext shape at the shape guard, not inside AGE', async () => {
    const codec = await makeCodec()
    await expect(codec.decrypt({ 0: 222, 1: 173 } as never, conversationAAD('x'))).rejects.toThrow(
      /neither a string nor bytes/,
    )
  })

  it('decrypts a byte view into a larger buffer', async () => {
    const codec = await makeCodec()
    const ct = base64.decode(FROZEN)
    const padded = new Uint8Array(ct.length + 6)
    padded.set(ct, 3)
    const view = padded.subarray(3, 3 + ct.length)
    expect(await codec.decrypt(view, conversationAAD('frozen-1'))).toBe('{"title":"frozen"}')
  })

  it('still refuses it under a different AAD', async () => {
    const codec = await makeCodec()
    await expect(codec.decrypt(FROZEN, conversationAAD('other'))).rejects.toThrow()
  })

  it('refuses it under another stanza tag, with the same key and AAD', async () => {
    const identity = deriveAgeIdentityFromRootKey(TEST_ROOT_KEY, 'dek.content')
    const tagged = await createAgeCodec(identity, { aadTag: 'aad:zs' })
    await expect(tagged.decrypt(FROZEN, conversationAAD('frozen-1'))).rejects.toThrow(
      /missing AAD stanza/,
    )
  })
})

// The tag is part of the wire format: a ciphertext opens only under the codec
// that names the same tag, whatever the key and the AAD. Two kinds of
// ciphertext under one tag could be opened as each other.
describe('age-codec — AAD stanza tag', () => {
  const aad = conversationAAD('conv-tag')
  const identity = deriveAgeIdentityFromRootKey(TEST_ROOT_KEY, 'dek.content')

  const headerOf = (ct: Uint8Array) => new TextDecoder().decode(ct.subarray(0, 400))
  const aadTagOf = (ct: Uint8Array) => headerOf(ct).match(/^-> (aad:\S+)$/m)?.[1]

  // The frozen artefact below pins what the default tag IS; this pins that a
  // codec built with no options still writes it.
  it('keeps the default tag for a codec built without options', async () => {
    const ct = await (await createAgeCodec(identity)).encrypt('default', aad)
    expect(aadTagOf(ct)).toBeDefined()
    expect(aadTagOf(ct)).toBe(aadTagOf(base64.decode(FROZEN)))
  })

  it('writes a named tag in place of the default', async () => {
    const codec = await createAgeCodec(identity, { aadTag: 'aad:zs' })
    const ct = await codec.encrypt('tagged', aad)
    const defaultTag = aadTagOf(await (await createAgeCodec(identity)).encrypt('x', aad))
    expect(headerOf(ct)).toContain('-> aad:zs\n')
    expect(defaultTag).toBeDefined()
    expect(headerOf(ct)).not.toContain(defaultTag)
    expect(await codec.decrypt(ct, aad)).toBe('tagged')
  })

  it('opens neither tag’s ciphertext under the other, for one key and one AAD', async () => {
    const plain = await createAgeCodec(identity)
    const tagged = await createAgeCodec(identity, { aadTag: 'aad:zs' })
    const fromPlain = await plain.encrypt('a', aad)
    const fromTagged = await tagged.encrypt('b', aad)
    await expect(tagged.decrypt(fromPlain, aad)).rejects.toThrow(/missing AAD stanza/)
    await expect(plain.decrypt(fromTagged, aad)).rejects.toThrow(/missing AAD stanza/)
  })
})

// The verifier's contract from the file header — "rejects any decrypt whose
// stanza is missing, duplicated, or mismatched" — pinned from the outside with
// hand-built AGE files, since the codec's own encrypt can only produce
// well-formed ones.
describe('age-codec — AAD stanza verifier', () => {
  const aad = conversationAAD('conv-stanza')

  class StanzaRecipient implements Recipient {
    constructor(private readonly body: Uint8Array) {}
    wrapFileKey(): Stanza[] {
      return [new Stanza(['aad:hayai'], this.body)]
    }
  }

  async function sealWith(...extra: Recipient[]): Promise<Uint8Array> {
    const identity = deriveAgeIdentityFromRootKey(TEST_ROOT_KEY, 'dek.content')
    const enc = new Encrypter()
    enc.addRecipient(await identityToRecipient(identity))
    for (const r of extra) enc.addRecipient(r)
    return enc.encrypt('bound')
  }

  it('accepts a file carrying exactly the right stanza (the control)', async () => {
    const codec = await makeCodec()
    const ct = await sealWith(new StanzaRecipient(sha256(aad)))
    expect(await codec.decrypt(ct, aad)).toBe('bound')
  })

  it('rejects a file with no AAD stanza, even though the key would unwrap it', async () => {
    const codec = await makeCodec()
    await expect(codec.decrypt(await sealWith(), aad)).rejects.toThrow(/missing AAD stanza/)
  })

  it('rejects a duplicated stanza even when both match', async () => {
    const codec = await makeCodec()
    const ct = await sealWith(new StanzaRecipient(sha256(aad)), new StanzaRecipient(sha256(aad)))
    await expect(codec.decrypt(ct, aad)).rejects.toThrow(/multiple AAD stanzas/)
  })

  it('rejects an over-long stanza body whose prefix matches', async () => {
    const codec = await makeCodec()
    const body = new Uint8Array(33)
    body.set(sha256(aad))
    await expect(codec.decrypt(await sealWith(new StanzaRecipient(body)), aad)).rejects.toThrow(
      /length mismatch/,
    )
  })

  it('rejects a hash differing only in its last byte', async () => {
    const codec = await makeCodec()
    const body = sha256(aad).slice()
    body[31] ^= 0x01
    await expect(codec.decrypt(await sealWith(new StanzaRecipient(body)), aad)).rejects.toThrow(
      /AAD mismatch/,
    )
  })
})
