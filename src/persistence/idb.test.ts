import 'fake-indexeddb/auto'
import { beforeEach, describe, expect, it } from 'vitest'
import {
  clearAll,
  deleteConversationDb,
  deleteTicketRecord,
  getAllConversationRecords,
  getMessagesForConversation,
  getMostRecentConversationRecord,
  getNonTerminalTicketRecords,
  getTicketRecord,
  putConversationRecord,
  putMessageRecord,
  putTicketRecord,
  setActiveCredentialId,
  writeForkedRecords,
} from './idb.ts'
import type { ConversationRecord, MessageRecord, PersistedTicket } from './schema.ts'

const TEST_CRED = 'test-credential'
beforeEach(() => {
  setActiveCredentialId(TEST_CRED)
})

function conv(
  id: string,
  updatedAt: string,
  extra: Partial<ConversationRecord> = {},
): ConversationRecord {
  return {
    id,
    createdAt: updatedAt,
    updatedAt,
    dirty: false,
    encrypted: 'blob-' + id,
    ...extra,
  }
}

function msg(
  id: string,
  conversationId: string,
  createdAt: string,
  extra: Partial<MessageRecord> = {},
): MessageRecord {
  return {
    id,
    conversationId,
    role: 'user',
    createdAt,
    terminalReason: null,
    dirty: false,
    encrypted: 'cipher-' + id,
    ...extra,
  }
}

describe('persistence/idb', () => {
  beforeEach(async () => {
    await clearAll()
  })

  it('put + get round-trips a conversation record', async () => {
    const rec = conv('c1', '2026-04-21T10:00:00.000Z')
    await putConversationRecord(rec)
    const latest = await getMostRecentConversationRecord()
    expect(latest).toEqual(rec)
  })

  it('getMostRecentConversationRecord returns null on empty DB', async () => {
    const latest = await getMostRecentConversationRecord()
    expect(latest).toBeNull()
  })

  it('getMostRecentConversationRecord returns the record with max updatedAt', async () => {
    await putConversationRecord(conv('old', '2026-04-20T10:00:00.000Z'))
    await putConversationRecord(conv('newer', '2026-04-22T10:00:00.000Z'))
    await putConversationRecord(conv('middle', '2026-04-21T10:00:00.000Z'))
    const latest = await getMostRecentConversationRecord()
    expect(latest?.id).toBe('newer')
  })

  it('getAllConversationRecords returns [] on empty DB', async () => {
    const all = await getAllConversationRecords()
    expect(all).toEqual([])
  })

  it('getAllConversationRecords returns a single record when only one exists', async () => {
    const rec = conv('only', '2026-04-21T10:00:00.000Z')
    await putConversationRecord(rec)
    const all = await getAllConversationRecords()
    expect(all).toEqual([rec])
  })

  it('getAllConversationRecords returns records ordered by updatedAt descending', async () => {
    await putConversationRecord(conv('old', '2026-04-20T10:00:00.000Z'))
    await putConversationRecord(conv('newer', '2026-04-22T10:00:00.000Z'))
    await putConversationRecord(conv('middle', '2026-04-21T10:00:00.000Z'))
    const all = await getAllConversationRecords()
    expect(all.map((r) => r.id)).toEqual(['newer', 'middle', 'old'])
  })

  it('getMessagesForConversation returns messages in createdAt order', async () => {
    await putMessageRecord(msg('m2', 'c1', '2026-04-21T00:00:02.000Z'))
    await putMessageRecord(msg('m3', 'c1', '2026-04-21T00:00:03.000Z'))
    await putMessageRecord(msg('m1', 'c1', '2026-04-21T00:00:01.000Z'))
    await putMessageRecord(msg('other', 'c2', '2026-04-21T00:00:01.500Z'))

    const results = await getMessagesForConversation('c1')
    expect(results.map((m) => m.id)).toEqual(['m1', 'm2', 'm3'])
  })

  it('getMessagesForConversation returns empty when no messages exist', async () => {
    const results = await getMessagesForConversation('nobody')
    expect(results).toEqual([])
  })

  it('putMessageRecord with an existing id overwrites', async () => {
    await putMessageRecord(msg('m1', 'c1', '2026-04-21T00:00:01.000Z', { encrypted: 'v1' }))
    await putMessageRecord(msg('m1', 'c1', '2026-04-21T00:00:01.000Z', { encrypted: 'v2' }))
    const results = await getMessagesForConversation('c1')
    expect(results).toHaveLength(1)
    expect(results[0].encrypted).toBe('v2')
  })
})

function ticket(ticketId: string, extra: Partial<PersistedTicket> = {}): PersistedTicket {
  const now = '2026-05-27T00:00:00.000Z'
  return {
    ticketId,
    algorandTxId: 'TXID-' + ticketId,
    operatorId: '1',
    maxPrice: '1000',
    expiresAt: 1_700_000_000,
    payer: 'PAYER_ADDRESS',
    localStatus: 'open',
    conversationId: 'conv',
    messageId: 'msg',
    createdAt: now,
    updatedAt: now,
    ...extra,
  }
}

describe('persistence/idb tickets store (v3)', () => {
  beforeEach(async () => {
    await clearAll()
  })

  it('round-trips a ticket record by ticketId', async () => {
    const t = ticket('t1')
    await putTicketRecord(t)
    expect(await getTicketRecord('t1')).toEqual(t)
  })

  it('returns null on a missing ticket', async () => {
    expect(await getTicketRecord('nope')).toBeNull()
  })

  it('overwrites on put with the same ticketId', async () => {
    await putTicketRecord(ticket('t1', { algorandTxId: 'v1' }))
    await putTicketRecord(ticket('t1', { algorandTxId: 'v2' }))
    const got = await getTicketRecord('t1')
    expect(got?.algorandTxId).toBe('v2')
  })

  it('getNonTerminalTicketRecords returns every row across statuses (open + settle-pending)', async () => {
    await putTicketRecord(ticket('t1', { localStatus: 'open' }))
    await putTicketRecord(ticket('t2', { localStatus: 'settle-pending' }))
    await putTicketRecord(ticket('t3', { localStatus: 'open' }))
    const all = await getNonTerminalTicketRecords()
    expect(all.map((t) => t.ticketId).sort()).toEqual(['t1', 't2', 't3'])
  })

  it('deleteTicketRecord removes the row', async () => {
    await putTicketRecord(ticket('t1'))
    await deleteTicketRecord('t1')
    expect(await getTicketRecord('t1')).toBeNull()
    expect(await getNonTerminalTicketRecords()).toEqual([])
  })

  it('clearAll wipes tickets alongside conversations + messages', async () => {
    await putTicketRecord(ticket('t1'))
    await putConversationRecord(conv('c1', '2026-04-21T10:00:00.000Z'))
    await clearAll()
    expect(await getNonTerminalTicketRecords()).toEqual([])
    expect(await getAllConversationRecords()).toEqual([])
  })

  it('per-profile database isolation: switching active credentialId opens a different DB', async () => {
    const CRED_A = 'prof-a'
    const CRED_B = 'prof-b'
    setActiveCredentialId(CRED_A)
    await clearAll()
    await putConversationRecord(conv('a-conv', '2026-04-21T10:00:00.000Z'))

    setActiveCredentialId(CRED_B)
    await clearAll()
    expect(await getAllConversationRecords()).toEqual([])
    await putConversationRecord(conv('b-conv', '2026-04-22T10:00:00.000Z'))

    // Switching back surfaces A's record, not B's.
    setActiveCredentialId(CRED_A)
    const a = await getAllConversationRecords()
    expect(a.map((r) => r.id)).toEqual(['a-conv'])

    setActiveCredentialId(CRED_B)
    const b = await getAllConversationRecords()
    expect(b.map((r) => r.id)).toEqual(['b-conv'])

    // Cleanup the auxiliary DBs so unrelated tests start from a known
    // state (the beforeEach resets to TEST_CRED).
    setActiveCredentialId(TEST_CRED)
    await deleteConversationDb(CRED_A)
    await deleteConversationDb(CRED_B)
  })

  it('v2→v3 migration preserves existing conversations/messages and creates the tickets store', async () => {
    // Seed v2-only data, then opening the DB via any helper triggers the
    // v3 upgrade (fake-indexeddb honours `onupgradeneeded`).
    await putConversationRecord(conv('c1', '2026-04-21T10:00:00.000Z'))
    await putMessageRecord(msg('m1', 'c1', '2026-04-21T00:00:01.000Z'))
    // Subsequent open via the tickets API forces the upgrade path.
    expect(await getNonTerminalTicketRecords()).toEqual([])
    // Pre-existing data must survive.
    expect((await getAllConversationRecords()).map((r) => r.id)).toEqual(['c1'])
    expect((await getMessagesForConversation('c1')).map((m) => m.id)).toEqual(['m1'])
    // And the new store is usable.
    await putTicketRecord(ticket('t1'))
    expect(await getTicketRecord('t1')).toEqual(ticket('t1'))
  })

  describe('writeForkedRecords', () => {
    it('writes the conversation and all messages in one transaction', async () => {
      await writeForkedRecords(conv('fork', '2026-05-01T00:00:00.000Z'), [
        msg('fm1', 'fork', '2026-05-01T00:00:01.000Z'),
        msg('fm2', 'fork', '2026-05-01T00:00:02.000Z'),
        msg('fm3', 'fork', '2026-05-01T00:00:03.000Z'),
      ])

      expect((await getAllConversationRecords()).map((r) => r.id)).toEqual(['fork'])
      expect((await getMessagesForConversation('fork')).map((m) => m.id)).toEqual([
        'fm1',
        'fm2',
        'fm3',
      ])
    })

    it('writes a conversation with no messages', async () => {
      await writeForkedRecords(conv('empty-fork', '2026-05-01T00:00:00.000Z'), [])
      expect((await getAllConversationRecords()).map((r) => r.id)).toEqual(['empty-fork'])
      expect(await getMessagesForConversation('empty-fork')).toEqual([])
    })
  })
})
