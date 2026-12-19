import 'fake-indexeddb/auto'
import { base64 } from '@scure/base'
import { beforeEach, describe, expect, it } from 'vitest'

import { locateProfileByCodec } from './profile-locator.ts'
import { createAgeCodec } from './age-codec.ts'
import { conversationAAD, messageAAD, type EncryptionCodec } from './codec.ts'
import { deleteConversationDb, writeProfileHistoryRecords } from './idb.ts'
import { deriveAgeIdentityFromRootKey } from '../auth/age-identity.ts'
import type { ConversationRecord, MessageRecord } from './schema.ts'

const ROOT_A = new Uint8Array(32).fill(0xa1)
const ROOT_B = new Uint8Array(32).fill(0xb2)
const CRED_A = 'profileAcred'
const CRED_B = 'profileBcred'

let codecA: EncryptionCodec
let codecB: EncryptionCodec

// Legacy string-shaped variant of the same record — what every build before
// the at-rest flip stored, and what this build has to keep probing correctly
// for as long as such rows exist.
async function sealLegacyString(codec: EncryptionCodec, id: string): Promise<ConversationRecord> {
  const rec = await seal(codec, id)
  return { ...rec, encrypted: asLegacyString(rec.encrypted) }
}

// Proves it produced the legacy shape. Without the assertion the helper can
// be neutered to return the bytes unchanged and the whole legacy-shape suite
// stays green — re-testing the native path under a name that claims otherwise.
function asLegacyString(encrypted: string | Uint8Array): string {
  expect(ArrayBuffer.isView(encrypted)).toBe(true)
  const text = base64.encode(encrypted as Uint8Array)
  expect(typeof text).toBe('string')
  return text
}

// The message probe binds `msg:{conversationId}:{id}`, so the two id
// components are not interchangeable — sealing under the real AAD is what
// makes the probe's own AAD construction assertable from outside.
async function sealMsgBytes(
  codec: EncryptionCodec,
  conversationId: string,
  id: string,
): Promise<MessageRecord> {
  const encrypted = await codec.encrypt('{"items":[]}', messageAAD(conversationId, id))
  return {
    id,
    conversationId,
    role: 'assistant',
    createdAt: '2026-01-01T00:00:00.000Z',
    terminalReason: null,
    dirty: false,
    encrypted: asLegacyString(encrypted),
  }
}

async function seal(codec: EncryptionCodec, id: string): Promise<ConversationRecord> {
  return {
    id,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    dirty: false,
    encrypted: await codec.encrypt('{"title":"t"}', conversationAAD(id)),
  }
}

beforeEach(async () => {
  codecA = await createAgeCodec(deriveAgeIdentityFromRootKey(ROOT_A, 'dek.content'))
  codecB = await createAgeCodec(deriveAgeIdentityFromRootKey(ROOT_B, 'dek.content'))
  await deleteConversationDb(CRED_A)
  await deleteConversationDb(CRED_B)
})

describe('locateProfileByCodec (Path 2 on-device source discovery)', () => {
  it('finds the profile whose records decrypt under the source codec', async () => {
    await writeProfileHistoryRecords(CRED_A, [await seal(codecA, 'a-1')], [])
    await writeProfileHistoryRecords(CRED_B, [await seal(codecB, 'b-1')], [])

    const result = await locateProfileByCodec(codecA)
    expect(result.enumerable).toBe(true)
    expect(result.credentialId).toBe(CRED_A)
  })

  it('returns null credentialId when no on-device profile matches', async () => {
    await writeProfileHistoryRecords(CRED_B, [await seal(codecB, 'b-1')], [])
    const result = await locateProfileByCodec(codecA)
    expect(result.enumerable).toBe(true)
    expect(result.credentialId).toBeNull()
  })

  it('honors the exclude list (skips the destination DB)', async () => {
    await writeProfileHistoryRecords(CRED_A, [await seal(codecA, 'a-1')], [])
    const result = await locateProfileByCodec(codecA, [CRED_A])
    expect(result.credentialId).toBeNull()
  })

  it('reports enumerable:false when indexedDB.databases() is unavailable', async () => {
    const factory = indexedDB as unknown as Record<string, unknown>
    const original = factory.databases
    try {
      // Simulate Firefox: shadow the prototype method with an own
      // `undefined` so the feature-detect sees no enumeration API.
      factory.databases = undefined
      const result = await locateProfileByCodec(codecA)
      expect(result.enumerable).toBe(false)
      expect(result.credentialId).toBeNull()
    } finally {
      factory.databases = original
    }
  })
})

// Without byte tolerance here the
// probe reports "this profile will not open", and multi-account detection
// silently loses the account rather than failing loudly.
describe('legacy string-shaped ciphertext probes', () => {
  it('locates a profile whose records are string-shaped', async () => {
    await writeProfileHistoryRecords(CRED_A, [await sealLegacyString(codecA, 'a-1')], [])
    await writeProfileHistoryRecords(CRED_B, [await sealLegacyString(codecB, 'b-1')], [])

    const result = await locateProfileByCodec(codecA)
    expect(result.credentialId).toBe(CRED_A)
  })

  it('still refuses a string-shaped record sealed under another profile', async () => {
    await writeProfileHistoryRecords(CRED_B, [await sealLegacyString(codecB, 'b-1')], [])
    const result = await locateProfileByCodec(codecA)
    expect(result.credentialId).toBeNull()
  })

  // `opensUnder` probes the conversation store FIRST and returns on it, so a
  // DB holding a conversation never reaches the message branch. Seeding
  // messages only is the sole way to execute it — and the branch exists for
  // exactly that archive, so leaving it unexercised means a profile that has
  // it is reported as "no such profile" on /recover, which is indistinguishable
  // from the user having no on-device history at all.
  it('locates a profile from a string-shaped MESSAGE record alone', async () => {
    await writeProfileHistoryRecords(CRED_A, [], [await sealMsgBytes(codecA, 'c-1', 'm-1')])
    expect((await locateProfileByCodec(codecA)).credentialId).toBe(CRED_A)
  })

  // `opensUnder` returns on the conversation probe rather than falling through
  // to the message probe, and the comment on that line says why: a foreign
  // blob in the conversation store means the WHOLE DB belongs to another
  // account. Deleting that `return false` lets a DB whose conversations are
  // foreign but whose messages happen to decrypt report as ours — which would
  // point a carry or a recovery at the wrong profile.
  // Every fixture in this file seeds exactly ONE record per store, which
  // leaves the ciphertext-to-AAD pairing inside `opensUnder` unpinned: probing
  // one record's ciphertext under a different record's AAD passes a
  // single-record suite and fails for every real profile, which has many. The
  // symptom is /recover reporting "no on-device history" — indistinguishable
  // from the user actually having none.
  it('locates a profile holding SEVERAL records, not just one', async () => {
    await writeProfileHistoryRecords(
      CRED_A,
      [await sealLegacyString(codecA, 'a-1'), await sealLegacyString(codecA, 'a-2')],
      [await sealMsgBytes(codecA, 'a-1', 'm-1'), await sealMsgBytes(codecA, 'a-1', 'm-2')],
    )
    expect((await locateProfileByCodec(codecA)).credentialId).toBe(CRED_A)
  })

  it('locates a profile from SEVERAL message records with no conversation', async () => {
    await writeProfileHistoryRecords(
      CRED_A,
      [],
      [await sealMsgBytes(codecA, 'c-1', 'm-1'), await sealMsgBytes(codecA, 'c-2', 'm-2')],
    )
    expect((await locateProfileByCodec(codecA)).credentialId).toBe(CRED_A)
  })

  it('refuses a DB whose conversation is foreign even if a message decrypts', async () => {
    await writeProfileHistoryRecords(
      CRED_A,
      [await sealLegacyString(codecB, 'c-1')],
      [await sealMsgBytes(codecA, 'c-1', 'm-1')],
    )
    expect((await locateProfileByCodec(codecA)).credentialId).toBeNull()
  })

  it('refuses a string-shaped message record sealed under another profile', async () => {
    await writeProfileHistoryRecords(CRED_B, [], [await sealMsgBytes(codecB, 'c-1', 'm-1')])
    expect((await locateProfileByCodec(codecA)).credentialId).toBeNull()
  })
})
