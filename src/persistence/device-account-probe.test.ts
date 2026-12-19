import 'fake-indexeddb/auto'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { probeDeviceConversationActivity } from './device-account-probe.ts'
import { deleteConversationDb, writeProfileHistoryRecords } from './idb.ts'
import type { ConversationRecord } from './schema.ts'

const CRED_A = 'probeAcred'
const CRED_B = 'probeBcred'

function conv(id: string): ConversationRecord {
  return {
    id,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    dirty: false,
    // Content is never decrypted by the probe (it only counts records), so a
    // dummy ciphertext string is sufficient.
    encrypted: 'ciphertext',
  }
}

beforeEach(async () => {
  await deleteConversationDb(CRED_A)
  await deleteConversationDb(CRED_B)
})

afterEach(async () => {
  await deleteConversationDb(CRED_A)
  await deleteConversationDb(CRED_B)
})

describe('probeDeviceConversationActivity', () => {
  it('returns true when a per-credential conversation DB holds history', async () => {
    await writeProfileHistoryRecords(CRED_A, [conv('a-1')], [])
    expect(await probeDeviceConversationActivity()).toBe(true)
  })

  it('returns true when any one of several profiles has history', async () => {
    // CRED_A: DB created but zero conversations; CRED_B: has one.
    await writeProfileHistoryRecords(CRED_A, [], [])
    await writeProfileHistoryRecords(CRED_B, [conv('b-1')], [])
    expect(await probeDeviceConversationActivity()).toBe(true)
  })

  it('returns false when no conversation DBs exist', async () => {
    expect(await probeDeviceConversationActivity()).toBe(false)
  })

  it('returns false for a profile DB that exists but holds zero conversations', async () => {
    // Mirrors "created a passkey / opened the shell but never chatted" — the
    // DB + stores exist (lazy create on first open) but carry no history.
    // hasWarmRecord is the intended fallback for that case, not this probe.
    await writeProfileHistoryRecords(CRED_A, [], [])
    expect(await probeDeviceConversationActivity()).toBe(false)
  })

  it('returns false when indexedDB.databases() is unavailable (e.g. Firefox)', async () => {
    await writeProfileHistoryRecords(CRED_A, [conv('a-1')], [])
    const factory = indexedDB as unknown as Record<string, unknown>
    const original = factory.databases
    try {
      // Simulate Firefox: shadow the prototype method with an own
      // `undefined` so the feature-detect sees no enumeration API.
      factory.databases = undefined
      expect(await probeDeviceConversationActivity()).toBe(false)
    } finally {
      factory.databases = original
    }
  })
})
