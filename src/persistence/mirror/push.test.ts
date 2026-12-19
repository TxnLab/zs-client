import 'fake-indexeddb/auto'
import { base64 } from '@scure/base'

import { beforeEach, describe, expect, it, vi } from 'vitest'

// The real ledger, wrapped so ONE test can make a single write reject. Every
// other call goes straight through.
vi.mock('./bookkeeping', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./bookkeeping')>()
  return { ...actual, putPushState: vi.fn(actual.putPushState) }
})

import { deriveAgeIdentityFromRootKey } from '../../auth/age-identity'
import { createAgeCodec } from '../age-codec'
import {
  clearAll,
  deleteConversationRecord,
  putConversationRecord,
  putMessageRecord,
  setActiveCredentialId,
} from '../idb'
import type { ConversationRecord, MessageRecord } from '../schema'
import {
  deleteMirrorDb,
  enqueueTombstone,
  getHlc,
  getPushState,
  getSeq,
  pendingTombstones,
  putPushState,
  setActiveMirrorCredential,
} from './bookkeeping'
import { stringifyWithBigint } from './bigint-json'
import { compareStamps } from './clock'
import { headPath } from './paths'
import { cheapFingerprint, legacyFingerprint, runPushPass, type PushContext } from './push'
import { createFakeFs, type FakeFs } from './test-helpers'

const CRED = 'test-credential'
const DEVICE = 'dddd0001'
const ROOT_KEY = new Uint8Array(Array.from({ length: 32 }, (_, i) => (i * 7 + 0x11) & 0xff))

let fs: FakeFs
let ctx: PushContext
let clock = 1_700_000_000_000

async function makeContext(): Promise<PushContext> {
  const codec = await createAgeCodec(deriveAgeIdentityFromRootKey(ROOT_KEY, 'dek.mirror'))
  return { codec, backend: fs.backend, deviceId: DEVICE, now: () => (clock += 1000) }
}

function conv(id: string, encrypted: string | Uint8Array = `ct-${id}`): ConversationRecord {
  return {
    id,
    createdAt: '2026-08-01T00:00:00.000Z',
    updatedAt: '2026-08-01T00:00:00.000Z',
    dirty: false,
    encrypted,
  }
}

// Carries model attribution BY DEFAULT, so every test in this file exercises
// the uint64 `operatorId`. A fixture without it let a plain `JSON.stringify`
// in the fingerprint path pass the whole suite and then throw
// "Do not know how to serialize a BigInt" on the first real assistant turn.
function msg(
  id: string,
  conversationId = 'conv-1',
  encrypted: string | Uint8Array = `ct-${id}`,
): MessageRecord {
  return {
    id,
    conversationId,
    role: 'assistant',
    createdAt: '2026-08-01T00:00:00.000Z',
    terminalReason: 'completed-clean',
    dirty: false,
    encrypted,
    model: { operatorId: 18_446_744_073_709_551_557n, modelId: 'gpt-x' },
  }
}

function convFiles(): string[] {
  return fs.paths().filter((p) => p.includes('/conversations/'))
}
function msgFiles(): string[] {
  return fs.paths().filter((p) => p.includes('/messages/'))
}
function tombFiles(): string[] {
  return fs.paths().filter((p) => p.includes('/tombstones/'))
}

beforeEach(async () => {
  setActiveCredentialId(CRED)
  setActiveMirrorCredential(CRED)
  await clearAll()
  await deleteMirrorDb(CRED)
  fs = createFakeFs()
  ctx = await makeContext()
})

describe('mirror/push — the reconciler never infers deletion', () => {
  it('a reconcile over an EMPTY IndexedDB writes no tombstones and deletes nothing', async () => {
    // THE regression guard for this feature. IndexedDB vanishes for reasons
    // that are not user intent — storage eviction, "clear site data", a
    // private window closing, a profile switch landing on an empty database.
    // If the reconciler treated "in the ledger but not in IDB" as a deletion,
    // any one of those on any one machine would tombstone the whole archive
    // and wipe the user's history on every other device.
    await putConversationRecord(conv('conv-1'))
    await putMessageRecord(msg('msg-1'))
    await runPushPass(ctx)

    const seeded = fs.paths()
    expect(seeded.length).toBeGreaterThan(0)

    // The catastrophe: every chat record disappears locally.
    await clearAll()
    const after = await runPushPass(ctx)

    expect(after.tombstonesFlushed).toBe(0)
    expect(tombFiles()).toEqual([])
    expect(fs.paths()).toEqual(seeded)
  })

  it('a record that vanishes mid-pass is skipped, not tombstoned', async () => {
    await putConversationRecord(conv('conv-1'))
    await runPushPass(ctx)
    await deleteConversationRecord('conv-1')

    // Deleted through the idb layer directly, with no journalled tombstone —
    // which is what an eviction or an out-of-band write looks like.
    const result = await runPushPass(ctx)

    expect(result.tombstonesFlushed).toBe(0)
    expect(tombFiles()).toEqual([])
  })

  it('is a no-op when there is no active credential rather than clearing anything', async () => {
    await putConversationRecord(conv('conv-1'))
    await runPushPass(ctx)
    const seeded = fs.paths()

    setActiveMirrorCredential(null)
    await expect(runPushPass(ctx)).rejects.toThrow()
    expect(fs.paths()).toEqual(seeded)
  })
})

describe('mirror/push — seeding and incremental passes', () => {
  it('seeds every existing record on the first pass', async () => {
    await putConversationRecord(conv('conv-1'))
    await putMessageRecord(msg('msg-1'))
    await putMessageRecord(msg('msg-2'))

    const result = await runPushPass(ctx)

    expect(result.conversationsPushed).toBe(1)
    expect(result.messagesPushed).toBe(2)
    expect(convFiles()).toHaveLength(1)
    expect(msgFiles()).toHaveLength(2)
  })

  it('writes records to disk as raw bytes, not base64 text', async () => {
    // Pinned at the filesystem boundary as well as in the sealer, because
    // this is where the cost actually lands: the sync provider keeps a local
    // copy, a cloud copy, version history, and a replica on every machine.
    await putConversationRecord(conv('conv-1'))
    await runPushPass(ctx)

    const bytes = fs.readBytes(`zs-chats/devices/${DEVICE}/conversations/conv-1.age`)!
    expect(new TextDecoder().decode(bytes.slice(0, 15))).toBe('age-encryption.')
    // Base64 would be ~33% larger and would contain only A–Z, a–z, 0–9, +, /,
    // = and newlines. Real ciphertext does not.
    expect(bytes.some((b) => b > 127)).toBe(true)
  })

  it('writes every record inside this device’s own subtree', async () => {
    // The one-writer-per-file invariant: no other device ever writes here, so
    // no sync client can fork one of our paths into a conflicted copy.
    await putConversationRecord(conv('conv-1'))
    await runPushPass(ctx)
    for (const path of fs.paths()) {
      expect(path.startsWith(`zs-chats/devices/${DEVICE}/`)).toBe(true)
    }
  })

  it('does not rewrite an unchanged record on a second pass', async () => {
    await putConversationRecord(conv('conv-1'))
    await runPushPass(ctx)
    fs.resetStats()

    const second = await runPushPass(ctx)

    expect(second.conversationsPushed).toBe(0)
    expect(fs.stats().writes).toBe(0)
  })

  it('re-pushes a record after it is mutated in place', async () => {
    // `userMessageEdited` rewrites items in place and `conversationCompacted`
    // re-persists every superseded turn, so an existing id legitimately
    // changes and must be republished.
    await putMessageRecord(msg('msg-1'))
    await runPushPass(ctx)

    await putMessageRecord(msg('msg-1', 'conv-1', 'ct-edited'))
    const result = await runPushPass(ctx)

    expect(result.messagesPushed).toBe(1)
  })

  it('catches a record written by a path that never produced a PersistOp', async () => {
    // A forked conversation goes through `persistForkedConversation`, called
    // straight from a thunk. Restore-from-backup and the account carry write
    // records directly too. The key diff finds all of them without those
    // paths knowing the mirror exists.
    await runPushPass(ctx)
    await putConversationRecord(conv('forked-conv'))
    await putMessageRecord(msg('forked-msg', 'forked-conv'))

    const result = await runPushPass(ctx)

    expect(result.conversationsPushed).toBe(1)
    expect(result.messagesPushed).toBe(1)
  })

  it('honours the dirty hint on a fast pass', async () => {
    await putConversationRecord(conv('conv-1'))
    await putConversationRecord(conv('conv-2'))

    const result = await runPushPass(ctx, {
      dirty: { conversations: new Set(['conv-1']), messages: new Set() },
    })

    expect(result.conversationsPushed).toBe(1)
    expect(convFiles()).toHaveLength(1)
  })

  it('collapses a compaction’s many re-persists into one pass', async () => {
    // `conversationCompacted` emits a putMessage for every superseded turn in
    // a single action — hundreds of them. Debounced into one pass, they cost
    // one write each and one head bump total, not one pass each.
    for (let i = 0; i < 50; i++) await putMessageRecord(msg(`msg-${i}`))
    await runPushPass(ctx)
    const seqAfterSeed = await getSeq()

    for (let i = 0; i < 50; i++) await putMessageRecord(msg(`msg-${i}`, 'conv-1', `compacted-${i}`))
    const result = await runPushPass(ctx)

    expect(result.messagesPushed).toBe(50)
    expect(await getSeq()).toBe(seqAfterSeed + 1)
  })
})

describe('mirror/push — register stamps', () => {
  it('bumps only the named register when the caller knows what changed', async () => {
    // A rename moves `title` and nothing else, so a device that only renamed
    // does not also claim a newer body — which is what keeps genuine
    // concurrent-edit splits rare.
    await putConversationRecord(conv('conv-1'))
    await runPushPass(ctx)
    const before = await getPushState('conv-1')

    await putConversationRecord({ ...conv('conv-1'), encrypted: 'ct-renamed' })
    await runPushPass(ctx, { changed: new Map([['conv-1', ['title']]]) })
    const after = await getPushState('conv-1')

    const beforeStamps = before!.stamps as Record<string, string>
    const afterStamps = after!.stamps as Record<string, string>
    expect(afterStamps.title > beforeStamps.title).toBe(true)
    expect(afterStamps.pinnedAt).toBe(beforeStamps.pinnedAt)
    expect(afterStamps.body).toBe(beforeStamps.body)
  })

  it('bumps every register when the caller gives no hint', async () => {
    await putConversationRecord(conv('conv-1'))
    await runPushPass(ctx)
    const before = (await getPushState('conv-1'))!.stamps as Record<string, string>

    await putConversationRecord({ ...conv('conv-1'), encrypted: 'ct-2' })
    await runPushPass(ctx)
    const after = (await getPushState('conv-1'))!.stamps as Record<string, string>

    for (const register of ['title', 'pinnedAt', 'systemPrompt', 'body']) {
      expect(after[register] > before[register]).toBe(true)
    }
  })
})

describe('mirror/push — tombstones', () => {
  it('flushes a journalled deletion to the folder', async () => {
    await enqueueTombstone({
      kind: 'conv',
      id: 'conv-9',
      at: '2026-08-21T00:00:00.000Z',
      stamp: '000000000001000.000000.dddd0001',
      flushed: false,
      attempts: 0,
    })

    const result = await runPushPass(ctx)

    expect(result.tombstonesFlushed).toBe(1)
    expect(tombFiles()).toHaveLength(1)
    expect(await pendingTombstones()).toHaveLength(0)
  })

  it('keeps a deletion queued when the folder rejects the write', async () => {
    // The journal is the only source of tombstones, so a lost flush is a lost
    // deletion — it must survive to the next pass.
    await enqueueTombstone({
      kind: 'conv',
      id: 'conv-9',
      at: '2026-08-21T00:00:00.000Z',
      stamp: '000000000001000.000000.dddd0001',
      flushed: false,
      attempts: 0,
    })
    fs.setPermission('prompt')

    const result = await runPushPass(ctx)

    expect(result.tombstonesFlushed).toBe(0)
    const stillPending = await pendingTombstones()
    expect(stillPending).toHaveLength(1)
    expect(stillPending[0].attempts).toBe(1)

    fs.setPermission('granted')
    expect((await runPushPass(ctx)).tombstonesFlushed).toBe(1)
  })
})

describe('mirror/push — resilience', () => {
  it('defers a record the sync client is holding open instead of failing the pass', async () => {
    await putConversationRecord(conv('conv-1'))
    await putConversationRecord(conv('conv-2'))
    fs.lock(`zs-chats/devices/${DEVICE}/conversations/conv-1.age`)

    const result = await runPushPass(ctx)

    expect(result.deferred).toBe(1)
    expect(result.conversationsPushed).toBe(1)

    fs.unlock(`zs-chats/devices/${DEVICE}/conversations/conv-1.age`)
    expect((await runPushPass(ctx)).conversationsPushed).toBe(1)
  })

  it('advertises a new seq for a pass whose only work was a deletion', async () => {
    // Deleting a chat produces a pass that flushes one tombstone and pushes
    // nothing. If that did not move the head seq, every peer on a timer tick
    // would short-circuit the subtree enumeration and never see the
    // tombstone — the delete would stall until someone happened to focus a
    // tab. Deletion is the privacy action this design prioritises above
    // everything, so it must not depend on that.
    await putConversationRecord(conv('conv-1'))
    await runPushPass(ctx)
    const before = await getSeq()

    await enqueueTombstone({
      kind: 'conv',
      id: 'conv-1',
      at: '2026-08-21T00:00:00.000Z',
      stamp: '000000000002000.000000.dddd0001',
      flushed: false,
      attempts: 0,
    })
    const result = await runPushPass(ctx)

    expect(result.tombstonesFlushed).toBe(1)
    expect(result.conversationsPushed).toBe(0)
    expect(result.messagesPushed).toBe(0)
    expect(await getSeq()).toBe(before + 1)
  })

  it('advertises a new seq only when something landed', async () => {
    await putConversationRecord(conv('conv-1'))
    await runPushPass(ctx)
    const afterWork = await getSeq()

    await runPushPass(ctx)

    // A no-op pass must not make peers burn a full subtree enumeration.
    expect(await getSeq()).toBe(afterWork)
  })
})

describe('mirror/push — fingerprint', () => {
  it('changes when a record is re-encrypted, even with identical fields', () => {
    // AGE ciphertext is randomised per encryption, so this detects "was
    // re-persisted", NOT "logically changed". Correct here because a
    // re-persist only follows a real mutation — but it means the fingerprint
    // can never be used to compare two devices' copies for equality.
    const a = cheapFingerprint(conv('conv-1', 'age-ciphertext-one'))
    const b = cheapFingerprint(conv('conv-1', 'age-ciphertext-two'))
    expect(a).not.toBe(b)
  })

  it('changes when only a plaintext pub field moves', () => {
    const before = cheapFingerprint(msg('msg-1'))
    const after = cheapFingerprint({ ...msg('msg-1'), terminalReason: 'user-aborted' })
    expect(before).not.toBe(after)
  })

  it('is stable for an unchanged record', () => {
    expect(cheapFingerprint(conv('conv-1'))).toBe(cheapFingerprint(conv('conv-1')))
  })

  // `schema.ts` widened `encrypted` to `string | Uint8Array`, and this function
  // consumes it directly without a shape branch. It has to stay
  // content-sensitive for BOTH shapes: it gates the push, so a byte-shaped
  // record whose ciphertext changed but whose length and pub fields did not
  // would otherwise be judged unchanged and never reach the mirror — silently,
  // and for good.
  it('is content-sensitive for byte-shaped records too', () => {
    const a = cheapFingerprint(conv('conv-1', new Uint8Array([1, 2, 3, 4]) as unknown as string))
    const b = cheapFingerprint(conv('conv-1', new Uint8Array([1, 2, 3, 5]) as unknown as string))
    expect(a).not.toBe(b)
    // ...and stable for the same bytes.
    expect(a).toBe(
      cheapFingerprint(conv('conv-1', new Uint8Array([1, 2, 3, 4]) as unknown as string)),
    )
  })

  // The shapes fingerprint DIFFERENTLY, which is expected and is exactly why
  // the write flip needs the dual-compare: without it the first pass after the
  // flip re-pushes every record in the archive, and so does a rollback.
  // Pinned here so that property is a stated fact rather than a surprise.
  it('differs between the two shapes of the SAME ciphertext', () => {
    const bytes = new Uint8Array([0xde, 0xad, 0xbe, 0xef])
    const asString = cheapFingerprint(conv('conv-1', base64.encode(bytes)))
    const asBytes = cheapFingerprint(conv('conv-1', bytes as unknown as string))
    expect(asBytes).not.toBe(asString)
  })

  it('survives a uint64 operatorId', () => {
    // `model.operatorId` is a bigint and a plain `JSON.stringify` throws
    // "Do not know how to serialize a BigInt" on it. Every assistant turn
    // produced by a real send carries one, so this threw on the first push of
    // a genuine archive while passing a suite whose fixtures omitted it.
    const withModel = msg('msg-1')
    expect(withModel.model?.operatorId).toBe(18_446_744_073_709_551_557n)
    expect(() => cheapFingerprint(withModel)).not.toThrow()
  })

  it('distinguishes two different operator ids', () => {
    // The tagged form must not collapse distinct uint64s — coercing through a
    // JS number would make ids above 2^53 compare equal.
    const a = cheapFingerprint({
      ...msg('msg-1'),
      model: { operatorId: 18_446_744_073_709_551_557n, modelId: 'gpt-x' },
    })
    const b = cheapFingerprint({
      ...msg('msg-1'),
      model: { operatorId: 18_446_744_073_709_551_558n, modelId: 'gpt-x' },
    })
    expect(a).not.toBe(b)
  })
})

// The stored `pushedFingerprint`
// was computed over the base64 string every build before the flip kept in
// IndexedDB; a row that moved to bytes underneath an unchanged ledger entry
// fingerprints differently. Observed live at release N: flipping 1645 records
// queued a complete re-seal and re-upload of the archive, and the revert
// queued another. The dual-compare is what absorbs that.
describe('mirror/push — fingerprint dual-compare across the at-rest flip', () => {
  function bytesOf(length: number, seed = 5): Uint8Array {
    return Uint8Array.from({ length }, (_, i) => (i * 37 + seed) & 0xff)
  }

  it('re-stamps a record whose row moved to bytes, and pushes nothing', async () => {
    const bytes = bytesOf(300)
    const asString = base64.encode(bytes)
    await putConversationRecord(conv('conv-1', asString))
    await putMessageRecord(msg('msg-1', 'conv-1', asString))
    await runPushPass(ctx)
    const seeded = fs.paths()
    expect((await getPushState('conv-1'))!.pushedFingerprint).toBe(
      cheapFingerprint(conv('conv-1', asString)),
    )

    // The release-N drill, in miniature: the rows change shape, nothing else.
    await putConversationRecord(conv('conv-1', bytes))
    await putMessageRecord(msg('msg-1', 'conv-1', bytes))
    fs.resetStats()
    const result = await runPushPass(ctx)

    expect(result.conversationsPushed).toBe(0)
    expect(result.messagesPushed).toBe(0)
    expect(fs.stats().writes).toBe(0)
    expect(fs.paths()).toEqual(seeded)
    // Re-stamped to the byte form, so the next pass needs no fallback at all.
    expect((await getPushState('conv-1'))!.pushedFingerprint).toBe(
      cheapFingerprint(conv('conv-1', bytes)),
    )
    expect((await getPushState('msg-1'))!.pushedFingerprint).toBe(
      cheapFingerprint(msg('msg-1', 'conv-1', bytes)),
    )
    const again = await runPushPass(ctx)
    expect(again.conversationsPushed + again.messagesPushed).toBe(0)
  })

  it('still pushes a byte-shaped record whose ciphertext genuinely changed', async () => {
    await putConversationRecord(conv('conv-1', base64.encode(bytesOf(300))))
    await putMessageRecord(msg('msg-1', 'conv-1', base64.encode(bytesOf(300))))
    await runPushPass(ctx)

    // Same length, same pub fields — only the bytes differ, as an AGE re-seal
    // of an equally long plaintext would.
    await putConversationRecord(conv('conv-1', bytesOf(300, 9)))
    await putMessageRecord(msg('msg-1', 'conv-1', bytesOf(300, 9)))
    fs.resetStats()
    const result = await runPushPass(ctx)
    expect(result.conversationsPushed).toBe(1)
    expect(result.messagesPushed).toBe(1)
    expect(fs.stats().writes).toBeGreaterThan(0)
  })

  // A re-stamp is bookkeeping, not a publish: every other field of the ledger
  // row — stamps (a peer must not see a register bump), appliedStamps (pull's
  // settled check), conversationId (dead-conversation retirement), the
  // retirement latch — rides through untouched.
  it('rewrites only the fingerprint when it re-stamps', async () => {
    const bytes = bytesOf(64)
    await putMessageRecord(msg('msg-1', 'conv-1', base64.encode(bytes)))
    await runPushPass(ctx)
    const pushed = (await getPushState('msg-1'))!
    const seeded = { ...pushed, appliedStamps: pushed.stamps, filesRetired: true }
    await putPushState(seeded)
    await putMessageRecord(msg('msg-1', 'conv-1', bytes))
    await runPushPass(ctx)
    const after = (await getPushState('msg-1'))!
    expect(after).toEqual({ ...seeded, pushedFingerprint: after.pushedFingerprint })
    expect(after.conversationId).toBe('conv-1')
    expect(after.pushedFingerprint).not.toBe(seeded.pushedFingerprint)
  })

  it('applies the same fallback on the deepVerify sweep', async () => {
    const bytes = bytesOf(300)
    await putConversationRecord(conv('conv-1', base64.encode(bytes)))
    await putMessageRecord(msg('msg-1', 'conv-1', base64.encode(bytes)))
    await runPushPass(ctx)
    await putConversationRecord(conv('conv-1', bytes))
    await putMessageRecord(msg('msg-1', 'conv-1', bytes))
    fs.resetStats()
    const result = await runPushPass(ctx, {
      dirty: { conversations: new Set(), messages: new Set() },
      deepVerify: true,
    })
    expect(result.conversationsPushed + result.messagesPushed).toBe(0)
    expect(fs.stats().writes).toBe(0)
    expect((await getPushState('msg-1'))!.pushedFingerprint).toBe(
      cheapFingerprint(msg('msg-1', 'conv-1', bytes)),
    )
  })

  // The re-stamp is awaited: a ledger write that fails must fail the pass, not
  // vanish as an unhandled rejection while the pass reports a clean no-op.
  it('fails the pass when the re-stamp write fails', async () => {
    const bytes = bytesOf(64)
    await putConversationRecord(conv('conv-1', base64.encode(bytes)))
    await runPushPass(ctx)
    await putConversationRecord(conv('conv-1', bytes))
    vi.mocked(putPushState).mockRejectedValueOnce(new Error('ledger closed'))
    await expect(runPushPass(ctx)).rejects.toThrow('ledger closed')
    expect(putPushState).toHaveBeenCalled()
  })

  // The re-stamp happens once. A pass over records that already match —
  // string rows on their original stamp, byte rows on the re-stamped one —
  // must not write the ledger at all, or every no-op poll rewrites a row per
  // record forever.
  it('writes no ledger rows on a pass where every record already matches', async () => {
    const bytes = bytesOf(64)
    await putConversationRecord(conv('conv-1', 'age-ciphertext-string'))
    await putMessageRecord(msg('msg-1', 'conv-1', base64.encode(bytes)))
    await runPushPass(ctx)
    await putMessageRecord(msg('msg-1', 'conv-1', bytes))
    await runPushPass(ctx) // the one re-stamp
    vi.mocked(putPushState).mockClear()
    const result = await runPushPass(ctx)
    expect(result.conversationsPushed + result.messagesPushed).toBe(0)
    expect(putPushState).not.toHaveBeenCalled()
  })

  it('fails the deepVerify sweep too when its re-stamp write fails', async () => {
    const bytes = bytesOf(64)
    await putConversationRecord(conv('conv-1', base64.encode(bytes)))
    await runPushPass(ctx)
    await putConversationRecord(conv('conv-1', bytes))
    vi.mocked(putPushState).mockRejectedValueOnce(new Error('ledger closed'))
    await expect(
      runPushPass(ctx, {
        dirty: { conversations: new Set(), messages: new Set() },
        deepVerify: true,
      }),
    ).rejects.toThrow('ledger closed')
  })

  it('never lets a string-shaped record match through the fallback', async () => {
    // A rollback edit: the row went bytes → string with a real change. The
    // legacy form is only consulted for byte-shaped rows, so the string row
    // is compared once, mismatches, and pushes.
    const bytes = bytesOf(300)
    await putConversationRecord(conv('conv-1', bytes))
    await runPushPass(ctx)
    await putConversationRecord(conv('conv-1', base64.encode(bytesOf(300, 9))))
    const result = await runPushPass(ctx)
    expect(result.conversationsPushed).toBe(1)
  })

  // The fallback must reproduce, bit for bit, what the string-era formula
  // stamped — `${b64.length}:${b64.slice(0, 128)}:${pub}` over the FULL
  // encoding — while being computed from a 96-byte prefix. Base64 packs 3
  // bytes into 4 characters, so 96 bytes are exactly 128 characters and a
  // shorter blob's whole padded string is what `slice(0, 128)` returned.
  // Every length below 200 crosses each padding case several times.
  it('legacyFingerprint reproduces the string-era stamp at every length', () => {
    for (const length of [...Array.from({ length: 201 }, (_, i) => i), 8192, 100_003]) {
      const bytes = bytesOf(length, length)
      const b64 = base64.encode(bytes)
      const { encrypted: _encrypted, ...pub } = msg('msg-1', 'conv-1', bytes)
      const literal = `${b64.length}:${b64.slice(0, 128)}:${stringifyWithBigint(pub)}`
      expect(legacyFingerprint(msg('msg-1', 'conv-1', bytes))).toBe(literal)
      expect(legacyFingerprint(msg('msg-1', 'conv-1', bytes))).toBe(
        cheapFingerprint(msg('msg-1', 'conv-1', b64)),
      )
    }
  })

  it('legacyFingerprint of a string-shaped record is its ordinary fingerprint', () => {
    expect(legacyFingerprint(conv('conv-1', 'age-ciphertext'))).toBe(
      cheapFingerprint(conv('conv-1', 'age-ciphertext')),
    )
  })

  // Interpolating a Uint8Array slice yields comma-joined decimals — up to 511
  // characters against 128 for a string — which would grow every pushState row
  // ~4× after the flip. The byte form is base64 of the first 128 bytes.
  it('formats the byte form as base64 of a 128-byte prefix, not comma-joined decimals', () => {
    const bytes = bytesOf(1000)
    const fp = cheapFingerprint(conv('conv-1', bytes))
    const prefix = `${bytes.length}:${base64.encode(bytes.subarray(0, 128))}:`
    expect(fp.startsWith(prefix)).toBe(true)
    expect(prefix.length).toBe(`${bytes.length}:`.length + 172 + 1)
    expect(fp.slice(0, prefix.length)).not.toContain(',')
  })
})

// The tier-3 sweep shares the dual-compare with the tier-2 loops but has its
// own candidate collection, and the conversation side of it was pinned only
// by "nothing pushed". Each of these fails on one specific way of breaking it.
describe('mirror/push — deepVerify sweep', () => {
  const sweep = { dirty: { conversations: new Set<string>(), messages: new Set<string>() } }

  it('detects an in-place conversation rewrite that no tee reported', async () => {
    await putConversationRecord(conv('conv-1', 'age-ciphertext-one'))
    await runPushPass(ctx)
    await putConversationRecord(conv('conv-1', 'age-ciphertext-two'))

    expect((await runPushPass(ctx, sweep)).conversationsPushed).toBe(0)
    fs.resetStats()
    const result = await runPushPass(ctx, { ...sweep, deepVerify: true })
    expect(result.conversationsPushed).toBe(1)
    expect(fs.stats().writes).toBeGreaterThan(0)
  })

  it('does not push a brand-new record twice on a first deepVerify pass', async () => {
    await putConversationRecord(conv('conv-1'))
    await putMessageRecord(msg('msg-1'))
    // No `dirty`: tier 2 walks every id and publishes both; the sweep, whose
    // ledger snapshot predates that, must not treat the unledgered rows as stale.
    const result = await runPushPass(ctx, { deepVerify: true })
    expect(result.conversationsPushed).toBe(1)
    expect(result.messagesPushed).toBe(1)
    expect(convFiles()).toHaveLength(1)
    expect(msgFiles()).toHaveLength(1)
  })

  // Sweep pushes are sequential and stop at the first failure, like tier 2:
  // a rejected write must not let later records upload behind it.
  it('stops the sweep at the first failed push', async () => {
    await putConversationRecord(conv('conv-a', 'age-one'))
    await putConversationRecord(conv('conv-b', 'age-one'))
    await runPushPass(ctx)
    const bPath = convFiles().find((p) => p.includes('conv-b'))!
    const bBefore = fs.readBytes(bPath)!
    await putConversationRecord(conv('conv-a', 'age-two'))
    await putConversationRecord(conv('conv-b', 'age-two'))
    fs.failNextWrite(convFiles().find((p) => p.includes('conv-a'))!)
    await expect(runPushPass(ctx, { ...sweep, deepVerify: true })).rejects.toThrow()
    expect(fs.readBytes(bPath)).toEqual(bBefore)
  })

  // A tier-3 re-push must carry the ledger entry forward: dropping
  // `appliedStamps` makes pull's settled check fail for that record on every
  // later pass, so its peer files are re-read on every poll forever.
  it('keeps appliedStamps on a re-push', async () => {
    await putConversationRecord(conv('conv-1', 'age-ciphertext-one'))
    await putMessageRecord(msg('msg-1', 'conv-1', 'age-ciphertext-one'))
    await runPushPass(ctx)
    for (const id of ['conv-1', 'msg-1']) {
      const state = (await getPushState(id))!
      await putPushState({ ...state, appliedStamps: state.stamps })
    }
    await putConversationRecord(conv('conv-1', 'age-ciphertext-two'))
    await putMessageRecord(msg('msg-1', 'conv-1', 'age-ciphertext-two'))
    const result = await runPushPass(ctx, { ...sweep, deepVerify: true })
    expect(result.conversationsPushed).toBe(1)
    expect(result.messagesPushed).toBe(1)
    expect((await getPushState('conv-1'))!.appliedStamps).toBeDefined()
    expect((await getPushState('msg-1'))!.appliedStamps).toBeDefined()
  })
})

// `nextStamp` ticks only the in-memory cursor; the one persistence of the
// ticked clock is the `setHlc` at the end of the pass. Without it a second
// pass — or a reload — under a frozen wall clock re-mints identical stamps,
// and a peer cannot order the two writes.
describe('mirror/push — clock persistence', () => {
  it('persists the ticked clock so a later pass under a frozen clock still advances', async () => {
    const frozen: PushContext = { ...ctx, now: () => 1_800_000_000_000 }
    const before = await getHlc()
    await putConversationRecord(conv('conv-1', 'age-ciphertext-one'))
    await runPushPass(frozen)
    const after = await getHlc()
    expect(after).not.toEqual(before)
    const first = (await getPushState('conv-1'))!.stamps as Record<string, string>

    await putConversationRecord(conv('conv-1', 'age-ciphertext-two'))
    await runPushPass(frozen)
    const second = (await getPushState('conv-1'))!.stamps as Record<string, string>
    expect(compareStamps(second.body, first.body)).toBeGreaterThan(0)
  })

  it('persists the clock even when the head write fails', async () => {
    const before = await getHlc()
    await putConversationRecord(conv('conv-1'))
    fs.failNextWrite(headPath(DEVICE).join('/'))
    await expect(runPushPass(ctx)).rejects.toThrow()
    expect(await getHlc()).not.toEqual(before)
  })
})

describe('mirror/push — dirty hints and byte views', () => {
  // An unchanged record skips ITSELF, not the rest of the sweep.
  it('keeps walking past an unchanged record to a changed one', async () => {
    await putConversationRecord(conv('conv-a', 'age-one'))
    await putConversationRecord(conv('conv-b', 'age-one'))
    await putMessageRecord(msg('msg-a', 'conv-a', 'age-one'))
    await putMessageRecord(msg('msg-b', 'conv-a', 'age-one'))
    await runPushPass(ctx)
    await putConversationRecord(conv('conv-b', 'age-two'))
    await putMessageRecord(msg('msg-b', 'conv-a', 'age-two'))
    const result = await runPushPass(ctx)
    expect(result.conversationsPushed).toBe(1)
    expect(result.messagesPushed).toBe(1)
  })

  // A vanished id skips ITSELF, not the rest of the hint set.
  it('keeps walking the dirty set past an id that vanished', async () => {
    await putConversationRecord(conv('conv-live'))
    await putMessageRecord(msg('msg-live', 'conv-live'))
    const result = await runPushPass(ctx, {
      dirty: {
        conversations: new Set(['conv-gone', 'conv-live']),
        messages: new Set(['msg-gone', 'msg-live']),
      },
    })
    expect(result.conversationsPushed).toBe(1)
    expect(result.messagesPushed).toBe(1)
    expect(convFiles()).toHaveLength(1)
    expect(msgFiles()).toHaveLength(1)
  })

  // Structured clone preserves views, so a row can come back with a
  // byteOffset; both fingerprints must read the viewed bytes, not the buffer.
  it('fingerprints a byte view the same as a copy of the same bytes', () => {
    const big = Uint8Array.from({ length: 400 }, (_, i) => (i * 31 + 3) & 0xff)
    const view = big.subarray(10)
    const copy = big.slice(10)
    expect(cheapFingerprint(conv('conv-1', view))).toBe(cheapFingerprint(conv('conv-1', copy)))
    expect(legacyFingerprint(conv('conv-1', view))).toBe(legacyFingerprint(conv('conv-1', copy)))
    expect(legacyFingerprint(conv('conv-1', view))).toBe(
      cheapFingerprint(conv('conv-1', base64.encode(copy))),
    )
  })
})
