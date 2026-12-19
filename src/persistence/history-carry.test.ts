import 'fake-indexeddb/auto'
import { base64 } from '@scure/base'
import { beforeEach, describe, expect, it } from 'vitest'

import { carryHistory } from './history-carry.ts'
import { createAgeCodec } from './age-codec.ts'
import { conversationAAD, messageAAD, type EncryptionCodec } from './codec.ts'
import { deleteConversationDb, readProfileHistoryRecords } from './idb.ts'
import { deriveAgeIdentityFromRootKey } from '../auth/age-identity.ts'
import type { ConversationRecord, MessageRecord } from './schema.ts'

// Two distinct "rootKeys" stand in for accounts A (source) and B
// (destination): different passkeys → different rootKeys → different
// dek.content codecs, which is the whole reason Path 2 must re-encrypt.
const ROOT_A = new Uint8Array(32).fill(0xa1)
const ROOT_B = new Uint8Array(32).fill(0xb2)
const DEST_CRED = 'destBcred'

let codecA: EncryptionCodec
let codecB: EncryptionCodec

async function sealConversation(
  codec: EncryptionCodec,
  id: string,
  plaintext: string,
): Promise<ConversationRecord> {
  return {
    id,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-02T00:00:00.000Z',
    dirty: false,
    encrypted: await codec.encrypt(plaintext, conversationAAD(id)),
  }
}

async function sealMessage(
  codec: EncryptionCodec,
  conversationId: string,
  id: string,
  plaintext: string,
  model?: MessageRecord['model'],
): Promise<MessageRecord> {
  const out: MessageRecord = {
    id,
    conversationId,
    role: 'assistant',
    createdAt: '2026-01-01T00:00:01.000Z',
    terminalReason: null,
    dirty: false,
    encrypted: await codec.encrypt(plaintext, messageAAD(conversationId, id)),
  }
  if (model) out.model = model
  return out
}

beforeEach(async () => {
  codecA = await createAgeCodec(deriveAgeIdentityFromRootKey(ROOT_A, 'dek.content'))
  codecB = await createAgeCodec(deriveAgeIdentityFromRootKey(ROOT_B, 'dek.content'))
  await deleteConversationDb(DEST_CRED)
})

describe('carryHistory (Path 2 keyed dek→dek carry)', () => {
  it('re-encrypts A→B preserving ids, AAD, and plaintext', async () => {
    const conv = await sealConversation(codecA, 'conv-1', '{"title":"hello"}')
    const msg = await sealMessage(codecA, 'conv-1', 'msg-1', '{"items":[]}')

    const counts = await carryHistory({
      source: { conversations: [conv], messages: [msg] },
      srcCodec: codecA,
      dstCodec: codecB,
      destCredentialId: DEST_CRED,
    })

    expect(counts.conversationsCarried).toBe(1)
    expect(counts.messagesCarried).toBe(1)
    expect(counts.conversationsFailed).toBe(0)
    expect(counts.messagesFailed).toBe(0)

    const stored = await readProfileHistoryRecords(DEST_CRED)
    expect(stored.conversations.map((c) => c.id)).toEqual(['conv-1'])
    expect(stored.messages.map((m) => m.id)).toEqual(['msg-1'])

    // The destination ciphertext is NEW (recoded under B), not the verbatim
    // A blob — a same-id re-encrypt under a different key yields different
    // bytes — yet it decrypts to the original plaintext under B's codec.
    expect(stored.conversations[0].encrypted).not.toEqual(conv.encrypted)
    const convPlain = await codecB.decrypt(
      stored.conversations[0].encrypted,
      conversationAAD('conv-1'),
    )
    expect(convPlain).toBe('{"title":"hello"}')
    const msgPlain = await codecB.decrypt(
      stored.messages[0].encrypted,
      messageAAD('conv-1', 'msg-1'),
    )
    expect(msgPlain).toBe('{"items":[]}')

    // Timestamps + dirty carried verbatim.
    expect(stored.conversations[0].createdAt).toBe(conv.createdAt)
    expect(stored.conversations[0].updatedAt).toBe(conv.updatedAt)
  })

  it('the carried ciphertext does NOT open under the source codec (it is a real recode)', async () => {
    const conv = await sealConversation(codecA, 'conv-x', '{"title":"x"}')
    await carryHistory({
      source: { conversations: [conv], messages: [] },
      srcCodec: codecA,
      dstCodec: codecB,
      destCredentialId: DEST_CRED,
    })
    const stored = await readProfileHistoryRecords(DEST_CRED)
    await expect(
      codecA.decrypt(stored.conversations[0].encrypted, conversationAAD('conv-x')),
    ).rejects.toBeTruthy()
  })

  it('preserves the bigint pub-side model attribution on messages', async () => {
    const model = { operatorId: 12345678901234567890n, modelId: 'gpt-x' }
    const msg = await sealMessage(codecA, 'conv-1', 'msg-m', '{"items":[]}', model)
    await carryHistory({
      source: { conversations: [], messages: [msg] },
      srcCodec: codecA,
      dstCodec: codecB,
      destCredentialId: DEST_CRED,
    })
    const stored = await readProfileHistoryRecords(DEST_CRED)
    expect(stored.messages[0].model?.operatorId).toBe(12345678901234567890n)
    expect(stored.messages[0].model?.modelId).toBe('gpt-x')
  })

  it('is per-record tolerant: a foreign blob is counted failed and skipped, the rest carry', async () => {
    const good = await sealConversation(codecA, 'conv-good', '{"title":"good"}')
    // A record sealed under B (foreign to A) won't decrypt under srcCodec=A.
    const foreign = await sealConversation(codecB, 'conv-foreign', '{"title":"foreign"}')

    const counts = await carryHistory({
      source: { conversations: [good, foreign], messages: [] },
      srcCodec: codecA,
      dstCodec: codecB,
      destCredentialId: DEST_CRED,
    })

    expect(counts.conversationsCarried).toBe(1)
    expect(counts.conversationsFailed).toBe(1)
    expect(counts.notes.some((n) => n.includes('conv-foreign'))).toBe(true)

    const stored = await readProfileHistoryRecords(DEST_CRED)
    expect(stored.conversations.map((c) => c.id)).toEqual(['conv-good'])
  })

  it('is additive + dedupe-by-id (idempotent re-run)', async () => {
    const conv = await sealConversation(codecA, 'conv-dup', '{"title":"dup"}')
    const args = {
      source: { conversations: [conv], messages: [] },
      srcCodec: codecA,
      dstCodec: codecB,
      destCredentialId: DEST_CRED,
    }
    const first = await carryHistory(args)
    expect(first.conversationsCarried).toBe(1)
    const second = await carryHistory(args)
    expect(second.conversationsCarried).toBe(0)
    expect(second.conversationsSkipped).toBe(1)

    const stored = await readProfileHistoryRecords(DEST_CRED)
    expect(stored.conversations).toHaveLength(1)
  })
})

// `carryHistory` decrypts under A
// and re-encrypts under B, so byte-intolerance here moves NOTHING while
// reporting success — the counts come from the loop that skipped every record.
describe('legacy string-shaped source records', () => {
  // Without the assertions the helper can be neutered to return the bytes
  // unchanged and the whole legacy-shape suite stays green — re-testing the
  // native path under a name that claims otherwise.
  function toLegacyString<T extends { encrypted: string | Uint8Array }>(rec: T): T {
    expect(ArrayBuffer.isView(rec.encrypted)).toBe(true)
    const encrypted = base64.encode(rec.encrypted as Uint8Array)
    expect(typeof encrypted).toBe('string')
    return { ...rec, encrypted }
  }

  it('carries a string-shaped conversation and message A→B', async () => {
    const conv = toLegacyString(await sealConversation(codecA, 'conv-1', '{"title":"hello"}'))
    const msg = toLegacyString(await sealMessage(codecA, 'conv-1', 'msg-1', '{"items":[]}'))

    const counts = await carryHistory({
      source: { conversations: [conv], messages: [msg] },
      srcCodec: codecA,
      dstCodec: codecB,
      destCredentialId: DEST_CRED,
    })
    expect(counts.conversationsCarried).toBe(1)
    expect(counts.messagesCarried).toBe(1)
    // The load-bearing half: byte-intolerance would surface as a FAILED count,
    // not an exception — the per-record catch swallows it.
    expect(counts.conversationsFailed).toBe(0)
    expect(counts.messagesFailed).toBe(0)

    const carried = await readProfileHistoryRecords(DEST_CRED)
    // Re-sealed under B, under the same record-ID-only AAD, with the plaintext
    // intact — and written back as the codec's bytes, whatever the source shape.
    expect(ArrayBuffer.isView(carried.conversations[0].encrypted)).toBe(true)
    expect(ArrayBuffer.isView(carried.messages[0].encrypted)).toBe(true)
    await expect(
      codecB.decrypt(carried.conversations[0].encrypted, conversationAAD('conv-1')),
    ).resolves.toBe('{"title":"hello"}')
    await expect(
      codecB.decrypt(carried.messages[0].encrypted, messageAAD('conv-1', 'msg-1')),
    ).resolves.toBe('{"items":[]}')
  })
})

describe('pub-field carry', () => {
  it('keeps a conversation\u2019s dirty flag verbatim', async () => {
    const conv = { ...(await sealConversation(codecA, 'conv-d', '{"title":"d"}')), dirty: true }
    await carryHistory({
      source: { conversations: [conv], messages: [] },
      srcCodec: codecA,
      dstCodec: codecB,
      destCredentialId: DEST_CRED,
    })
    const carried = await readProfileHistoryRecords(DEST_CRED)
    expect(carried.conversations.find((c) => c.id === 'conv-d')?.dirty).toBe(true)
  })
})
