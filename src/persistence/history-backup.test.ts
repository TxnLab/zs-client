import 'fake-indexeddb/auto'
import { base64 } from '@scure/base'
import { beforeEach, describe, expect, it } from 'vitest'
import {
  clearAll,
  getAllConversationRecords,
  getAllMessageRecords,
  importHistoryRecords,
  putConversationRecord,
  putMessageRecord,
  setActiveCredentialId,
  type ConversationRecord,
  type MessageRecord,
} from './index.ts'
import {
  BACKUP_FORMAT,
  BACKUP_VERSION,
  HistoryBackupError,
  backupFilename,
  importHistoryBackup,
  parseHistoryBackup,
  serializeHistoryBackup,
} from './history-backup.ts'

setActiveCredentialId('test-credential')

function mkConvRecord(id: string, extra: Partial<ConversationRecord> = {}): ConversationRecord {
  return {
    id,
    createdAt: '2026-06-16T00:00:00.000Z',
    updatedAt: '2026-06-16T00:00:05.000Z',
    dirty: false,
    encrypted: `ciphertext-conv-${id}`,
    ...extra,
  }
}

function mkMsgRecord(
  id: string,
  conversationId: string,
  extra: Partial<MessageRecord> = {},
): MessageRecord {
  return {
    id,
    conversationId,
    role: 'user',
    createdAt: '2026-06-16T00:00:01.000Z',
    terminalReason: null,
    dirty: false,
    encrypted: `ciphertext-msg-${id}`,
    ...extra,
  }
}

describe('serializeHistoryBackup / parseHistoryBackup', () => {
  it('round-trips raw records verbatim through the versioned envelope', () => {
    const conversations = [mkConvRecord('c1'), mkConvRecord('c2')]
    const messages = [mkMsgRecord('m1', 'c1'), mkMsgRecord('m2', 'c1')]
    const json = serializeHistoryBackup(conversations, messages, '2026-06-16T12:00:00.000Z')
    const parsed = parseHistoryBackup(json)
    expect(parsed.format).toBe(BACKUP_FORMAT)
    expect(parsed.version).toBe(BACKUP_VERSION)
    expect(parsed.exportedAt).toBe('2026-06-16T12:00:00.000Z')
    expect(parsed.conversations).toEqual(conversations)
    expect(parsed.messages).toEqual(messages)
  })

  it('preserves a bigint operatorId on the message pub-side model field', () => {
    const messages = [
      mkMsgRecord('m1', 'c1', {
        role: 'assistant',
        model: { operatorId: 12345678901234567890n, modelId: 'gpt-x' },
      }),
    ]
    const json = serializeHistoryBackup([mkConvRecord('c1')], messages, 'now')
    // bigint isn't representable as a raw JSON number — it must be tagged.
    expect(json).not.toContain('12345678901234567890,')
    const parsed = parseHistoryBackup(json)
    expect(parsed.messages[0].model).toEqual({
      operatorId: 12345678901234567890n,
      modelId: 'gpt-x',
    })
    expect(typeof parsed.messages[0].model?.operatorId).toBe('bigint')
  })

  it('serialises empty record arrays without error', () => {
    const parsed = parseHistoryBackup(serializeHistoryBackup([], [], 'now'))
    expect(parsed.conversations).toEqual([])
    expect(parsed.messages).toEqual([])
  })

  it('rejects non-JSON input', () => {
    expect(() => parseHistoryBackup('not json {')).toThrow(HistoryBackupError)
    expect(() => parseHistoryBackup('not json {')).toThrow(/invalid JSON/i)
  })

  it('rejects a file with the wrong format discriminator', () => {
    const json = JSON.stringify({ version: 1, conversations: [], messages: [] })
    expect(() => parseHistoryBackup(json)).toThrow(/ZeroSignal chat backup/i)
  })

  it('rejects an unsupported version', () => {
    const json = JSON.stringify({
      format: BACKUP_FORMAT,
      version: 999,
      conversations: [],
      messages: [],
    })
    expect(() => parseHistoryBackup(json)).toThrow(HistoryBackupError)
    expect(() => parseHistoryBackup(json)).toThrow(/version 999/i)
  })

  it('rejects malformed record arrays', () => {
    const missingArrays = JSON.stringify({ format: BACKUP_FORMAT, version: BACKUP_VERSION })
    expect(() => parseHistoryBackup(missingArrays)).toThrow(/malformed/i)

    const badRecord = JSON.stringify({
      format: BACKUP_FORMAT,
      version: BACKUP_VERSION,
      conversations: [{ id: 'c1' /* no encrypted */ }],
      messages: [],
    })
    expect(() => parseHistoryBackup(badRecord)).toThrow(/malformed/i)
  })
})

describe('backupFilename', () => {
  it('stamps the local date as zerosignal-chat-backup-YYYY-MM-DD.json', () => {
    expect(backupFilename(new Date(2026, 5, 9))).toBe('zerosignal-chat-backup-2026-06-09.json')
  })
})

describe('importHistoryRecords (dedupe-by-id, additive)', () => {
  beforeEach(async () => {
    await clearAll()
  })

  it('writes all records into an empty store and reports added counts', async () => {
    const counts = await importHistoryRecords(
      [mkConvRecord('c1'), mkConvRecord('c2')],
      [mkMsgRecord('m1', 'c1'), mkMsgRecord('m2', 'c2')],
    )
    expect(counts).toEqual({
      conversationsAdded: 2,
      conversationsSkipped: 0,
      messagesAdded: 2,
      messagesSkipped: 0,
    })
    expect((await getAllConversationRecords()).map((r) => r.id).sort()).toEqual(['c1', 'c2'])
    expect((await getAllMessageRecords()).map((r) => r.id).sort()).toEqual(['m1', 'm2'])
  })

  it('skips records whose id already exists (idempotent re-import)', async () => {
    const convs = [mkConvRecord('c1')]
    const msgs = [mkMsgRecord('m1', 'c1')]
    await importHistoryRecords(convs, msgs)
    const second = await importHistoryRecords(convs, msgs)
    expect(second).toEqual({
      conversationsAdded: 0,
      conversationsSkipped: 1,
      messagesAdded: 0,
      messagesSkipped: 1,
    })
    // No duplication — store still holds exactly one of each.
    expect(await getAllConversationRecords()).toHaveLength(1)
    expect(await getAllMessageRecords()).toHaveLength(1)
  })

  it('merges additively: new records land, existing are skipped, nothing is deleted', async () => {
    await putConversationRecord(mkConvRecord('c1', { encrypted: 'ORIGINAL' }))
    await putMessageRecord(mkMsgRecord('m1', 'c1'))
    const counts = await importHistoryRecords(
      [mkConvRecord('c1', { encrypted: 'INCOMING' }), mkConvRecord('c2')],
      [mkMsgRecord('m1', 'c1', { encrypted: 'INCOMING' }), mkMsgRecord('m2', 'c2')],
    )
    expect(counts).toEqual({
      conversationsAdded: 1,
      conversationsSkipped: 1,
      messagesAdded: 1,
      messagesSkipped: 1,
    })
    const convs = await getAllConversationRecords()
    expect(convs.map((r) => r.id).sort()).toEqual(['c1', 'c2'])
    // Skip means the pre-existing record is NOT overwritten.
    expect(convs.find((r) => r.id === 'c1')?.encrypted).toBe('ORIGINAL')
  })
})

// The archive format is one of the external formats held FIXED at base64
// through the at-rest bytes migration. That is what keeps BACKUP_VERSION at 1: an
// archive written by a build that stores bytes must still restore on a build
// that does not, and vice versa.
describe('byte-shaped ciphertext at the archive boundary', () => {
  const CT_BYTES = new Uint8Array([0xde, 0xad, 0xbe, 0xef, 0x00, 0x7f, 0x41])

  it('exports a byte-shaped record as the canonical base64 string', () => {
    const json = serializeHistoryBackup(
      [mkConvRecord('c1', { encrypted: CT_BYTES })],
      [mkMsgRecord('m1', 'c1', { encrypted: CT_BYTES })],
      '2026-06-16T12:00:00.000Z',
    )
    const raw = JSON.parse(json) as {
      conversations: { encrypted: unknown }[]
      messages: { encrypted: unknown }[]
    }
    expect(raw.conversations[0].encrypted).toBe(base64.encode(CT_BYTES))
    expect(raw.messages[0].encrypted).toBe(base64.encode(CT_BYTES))
  })

  // `assertRecordId`'s `typeof !== 'string'` guard is unchanged by this
  // release, so `parseHistoryBackup` IS the pre-change parser. Without the
  // encode, a Uint8Array serialises to `{"0":222,"1":173,...}` — valid JSON
  // the guard rejects, carrying no recoverable ciphertext.
  it('produces an archive the pre-change parser accepts', () => {
    const json = serializeHistoryBackup(
      [mkConvRecord('c1', { encrypted: CT_BYTES })],
      [mkMsgRecord('m1', 'c1', { encrypted: CT_BYTES })],
      '2026-06-16T12:00:00.000Z',
    )
    const parsed = parseHistoryBackup(json)
    expect(parsed.version).toBe(BACKUP_VERSION)
    expect(parsed.conversations[0].encrypted).toBe(base64.encode(CT_BYTES))
  })

  // Single-element fixtures pin only element 0 of each `.map`, so a boundary
  // that converted the first record and passed the rest through would look
  // correct. Records 2..n would serialise as `{"0":222,...}` — rejected on
  // import, and carrying no recoverable ciphertext.
  // DISTINCT ciphertext per record on purpose. With one shared constant, a
  // mapper that computes the first record's base64 once and reuses it for the
  // rest exports and re-imports perfectly cleanly — while having swapped every
  // conversation's and every message's ciphertext for record 1's. Asserting
  // the loop RUNS is not the same as asserting it is a per-record function.
  it('converts EVERY record in both arrays, each to its OWN ciphertext', () => {
    const ct = (n: number) => new Uint8Array([n, n + 1, n + 2, n + 3])
    const json = serializeHistoryBackup(
      [
        mkConvRecord('c1', { encrypted: ct(10) }),
        mkConvRecord('c2', { encrypted: ct(20) }),
        mkConvRecord('c3', { encrypted: ct(30) }),
      ],
      [
        mkMsgRecord('m1', 'c1', { encrypted: ct(40) }),
        mkMsgRecord('m2', 'c1', { encrypted: ct(50) }),
      ],
      '2026-06-16T12:00:00.000Z',
    )
    const raw = JSON.parse(json) as {
      conversations: { encrypted: unknown }[]
      messages: { encrypted: unknown }[]
    }
    expect(raw.conversations.map((r) => r.encrypted)).toEqual([
      base64.encode(ct(10)),
      base64.encode(ct(20)),
      base64.encode(ct(30)),
    ])
    expect(raw.messages.map((r) => r.encrypted)).toEqual([
      base64.encode(ct(40)),
      base64.encode(ct(50)),
    ])
  })

  // The archive boundary's counterpart to the envelope's bigint test. Both
  // formats are "held fixed at base64" by the same decision, but only the
  // envelope pinned that its rebuild preserves the optional pub-side fields —
  // so the archive could drop `model` from every byte-shaped message and no
  // test would notice the attribution vanishing from a restore.
  it('preserves a byte-shaped message record\u2019s bigint model attribution', () => {
    const model = { operatorId: 18_446_744_073_709_551_557n, modelId: 'gpt-x' }
    const json = serializeHistoryBackup(
      [],
      [mkMsgRecord('m1', 'c1', { encrypted: CT_BYTES, model })],
      '2026-06-16T12:00:00.000Z',
    )
    const parsed = parseHistoryBackup(json)
    expect(parsed.messages[0].model?.operatorId).toBe(model.operatorId)
    expect(parsed.messages[0].model?.modelId).toBe('gpt-x')
    expect(parsed.messages[0].encrypted).toBe(base64.encode(CT_BYTES))
  })

  // `serializeHistoryBackup`'s docblock promises it is pure. The rebuild can be
  // turned into an in-place write on the caller's own record and every
  // assertion about the OUTPUT still passes — while the records handed in
  // (read straight from IDB by `exportHistoryBackup`) have their `encrypted`
  // silently rewritten from bytes to a string as a side effect of exporting.
  // The normalisation's guard is `typeof === 'string'`, not a truthiness or
  // length test. A zero-length byte ciphertext is the input that separates
  // them: it must still become `''` (a string the archive parser accepts)
  // rather than escaping to `{}`, which parseHistoryBackup rejects.
  it('normalises a zero-length byte ciphertext to the empty string', () => {
    const json = serializeHistoryBackup(
      [mkConvRecord('c1', { encrypted: new Uint8Array() })],
      [],
      '2026-06-16T12:00:00.000Z',
    )
    expect(
      (JSON.parse(json) as { conversations: { encrypted: unknown }[] }).conversations[0].encrypted,
    ).toBe('')
    expect(() => parseHistoryBackup(json)).not.toThrow()
  })

  it('does not mutate the records it is given', () => {
    const conv = mkConvRecord('c1', { encrypted: CT_BYTES })
    const msg = mkMsgRecord('m1', 'c1', { encrypted: CT_BYTES })
    serializeHistoryBackup([conv], [msg], '2026-06-16T12:00:00.000Z')
    expect(conv.encrypted).toBe(CT_BYTES)
    expect(msg.encrypted).toBe(CT_BYTES)
  })

  it('a byte-shaped and a string-shaped record of the same ciphertext export identically', () => {
    const asBytes = serializeHistoryBackup(
      [mkConvRecord('c1', { encrypted: CT_BYTES })],
      [],
      '2026-06-16T12:00:00.000Z',
    )
    const asString = serializeHistoryBackup(
      [mkConvRecord('c1', { encrypted: base64.encode(CT_BYTES) })],
      [],
      '2026-06-16T12:00:00.000Z',
    )
    expect(asBytes).toBe(asString)
  })

  // The reader-side half. The block above claims a byte-shaped record would
  // serialise to `{"0":222,...}` and that `parseHistoryBackup` rejects it —
  // which was prose: `assertRecordId`'s check weakens to a null-check with
  // every other test still green, and such an archive would then import
  // records carrying no recoverable ciphertext.
  it('rejects an archive whose ciphertext is a serialised byte array', () => {
    // Both forms: the object a plain JSON.stringify produces, and the array
    // any `Array.from(bytes)` producer writes.
    for (const encrypted of [{ 0: 222, 1: 173 }, [222, 173]]) {
      const bad = JSON.stringify({
        format: BACKUP_FORMAT,
        version: BACKUP_VERSION,
        exportedAt: '2026-06-16T12:00:00.000Z',
        conversations: [{ ...mkConvRecord('c1'), encrypted }],
        messages: [],
      })
      expect(() => parseHistoryBackup(bad)).toThrow(HistoryBackupError)
    }
  })

  // The no-observable-change half: this release must not alter one byte of
  // what an existing string-shaped archive serialises to.
  it('leaves a string-shaped record byte-identical', () => {
    const json = serializeHistoryBackup(
      [mkConvRecord('c1')],
      [mkMsgRecord('m1', 'c1')],
      '2026-06-16T12:00:00.000Z',
    )
    expect(json).toBe(
      JSON.stringify(
        {
          format: BACKUP_FORMAT,
          version: BACKUP_VERSION,
          exportedAt: '2026-06-16T12:00:00.000Z',
          conversations: [mkConvRecord('c1')],
          messages: [mkMsgRecord('m1', 'c1')],
        },
        null,
        2,
      ),
    )
  })
})

// BACKUP_VERSION is used symmetrically by serialize and parse, and every other
// test in this file refers to the CONSTANT — so bumping it round-trips cleanly
// while making new archives unreadable on every shipped build and every
// existing archive unrestorable. The at-rest bytes migration
// commits to holding it at 1
// precisely because the wire shape does not change; that commitment is worth
// nothing unless something outside the round-trip asserts it.
describe('archive format constants (external compatibility)', () => {
  it('pins the version at 1', () => {
    expect(BACKUP_VERSION).toBe(1)
    expect(BACKUP_FORMAT).toBe('zerosignal-chat-backup')
  })

  // A v1 archive as an earlier build actually wrote it, checked in verbatim
  // rather than produced by `serializeHistoryBackup` — a round-trip cannot
  // notice the serialiser and the parser drifting together.
  it('restores a frozen v1 archive', () => {
    const frozen = [
      '{',
      '  "format": "zerosignal-chat-backup",',
      '  "version": 1,',
      '  "exportedAt": "2026-06-16T12:00:00.000Z",',
      '  "conversations": [',
      '    {',
      '      "id": "c1",',
      '      "createdAt": "2026-06-16T00:00:00.000Z",',
      '      "updatedAt": "2026-06-16T00:00:05.000Z",',
      '      "dirty": false,',
      '      "encrypted": "3q2+7wB/QQ=="',
      '    }',
      '  ],',
      '  "messages": []',
      '}',
    ].join('\n')
    const parsed = parseHistoryBackup(frozen)
    expect(parsed.version).toBe(1)
    expect(parsed.conversations[0].encrypted).toBe('3q2+7wB/QQ==')
  })
})

// The archive is base64 by format;
// the store holds bytes. Converting at import is what keeps a restore from
// re-seeding the legacy shape into a converging store.
describe('importHistoryBackup — ingress normalisation', () => {
  beforeEach(async () => {
    await clearAll()
  })

  function bytesOf(length: number, seed = 5): Uint8Array {
    return Uint8Array.from({ length }, (_, i) => (i * 37 + seed) & 0xff)
  }

  it('stores a string-era archive’s records as bytes', async () => {
    const convBytes = bytesOf(40, 1)
    const msgBytes = bytesOf(40, 2)
    const json = serializeHistoryBackup(
      [mkConvRecord('c1', { encrypted: base64.encode(convBytes) })],
      [mkMsgRecord('m1', 'c1', { encrypted: base64.encode(msgBytes) })],
      '2026-09-01T00:00:00.000Z',
    )
    const counts = await importHistoryBackup(json)
    expect(counts.conversationsAdded).toBe(1)
    expect(counts.messagesAdded).toBe(1)

    const [conv] = await getAllConversationRecords()
    const [msg] = await getAllMessageRecords()
    expect(ArrayBuffer.isView(conv.encrypted)).toBe(true)
    expect(ArrayBuffer.isView(msg.encrypted)).toBe(true)
    expect(Array.from(conv.encrypted as Uint8Array)).toEqual(Array.from(convBytes))
    expect(Array.from(msg.encrypted as Uint8Array)).toEqual(Array.from(msgBytes))
  })

  // Structured clone preserves a view (offset + length over a larger buffer),
  // so a record can come back from IndexedDB as one. The archive must hold
  // exactly the viewed bytes, never the whole backing buffer.
  it('exports a byte view without its backing buffer', () => {
    const backing = bytesOf(32, 7)
    const view = backing.subarray(4, 12)
    const json = serializeHistoryBackup([mkConvRecord('c1', { encrypted: view })], [], 't')
    const [conv] = parseHistoryBackup(json).conversations
    expect(Array.from(base64.decode(conv.encrypted as string))).toEqual(Array.from(view))
  })

  // Within ONE archive dedupe does not apply: the batch issues every get before
  // any put lands, so both occurrences count as added and the LAST body wins.
  // Pre-existing behaviour, pinned because normalisation now maps the arrays
  // before the store sees them and a reorder there would silently flip it.
  it('lets the last of two records sharing an id in one archive win', async () => {
    const json = serializeHistoryBackup(
      [
        mkConvRecord('c1', { encrypted: base64.encode(bytesOf(8, 1)) }),
        mkConvRecord('c1', { encrypted: base64.encode(bytesOf(8, 2)) }),
      ],
      [
        mkMsgRecord('m1', 'c1', { encrypted: base64.encode(bytesOf(8, 3)) }),
        mkMsgRecord('m1', 'c1', { encrypted: base64.encode(bytesOf(8, 4)) }),
      ],
      't',
    )
    const counts = await importHistoryBackup(json)
    expect(counts).toEqual({
      conversationsAdded: 2,
      conversationsSkipped: 0,
      messagesAdded: 2,
      messagesSkipped: 0,
    })
    const convs = await getAllConversationRecords()
    const msgs = await getAllMessageRecords()
    expect(convs).toHaveLength(1)
    expect(msgs).toHaveLength(1)
    expect(Array.from(convs[0].encrypted as Uint8Array)).toEqual(Array.from(bytesOf(8, 2)))
    expect(Array.from(msgs[0].encrypted as Uint8Array)).toEqual(Array.from(bytesOf(8, 4)))
  })

  // The empty string is valid base64 of zero bytes and passes the parser;
  // normalisation applies to it like any other string.
  it('normalises an empty-string ciphertext to zero bytes', async () => {
    const json = serializeHistoryBackup([mkConvRecord('c1', { encrypted: '' })], [], 't')
    await importHistoryBackup(json)
    const [conv] = await getAllConversationRecords()
    expect(ArrayBuffer.isView(conv.encrypted)).toBe(true)
    expect((conv.encrypted as Uint8Array).length).toBe(0)
  })

  it('restores a byte-era export on this build as the same bytes', async () => {
    const bytes = bytesOf(40, 3)
    const json = serializeHistoryBackup(
      [mkConvRecord('c1', { encrypted: bytes })],
      [],
      '2026-09-01T00:00:00.000Z',
    )
    await importHistoryBackup(json)
    const [conv] = await getAllConversationRecords()
    expect(Array.from(conv.encrypted as Uint8Array)).toEqual(Array.from(bytes))
  })

  // Verbatim rather than a `HistoryBackupError`: the parser already accepted
  // the file, and the record fails closed at decrypt exactly as it did before.
  it('keeps a record whose ciphertext is not base64 verbatim', async () => {
    const json = serializeHistoryBackup(
      [mkConvRecord('c1')],
      [mkMsgRecord('m1', 'c1')],
      '2026-09-01T00:00:00.000Z',
    )
    await importHistoryBackup(json)
    const [conv] = await getAllConversationRecords()
    const [msg] = await getAllMessageRecords()
    expect(conv.encrypted).toBe('ciphertext-conv-c1')
    expect(msg.encrypted).toBe('ciphertext-msg-m1')
  })
})
