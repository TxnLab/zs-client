import 'fake-indexeddb/auto'
import { base64 } from '@scure/base'

import { beforeEach, describe, expect, it, vi } from 'vitest'

// The real store, wrapped so a test can make ONE record write reject. Every
// other call goes straight through.
vi.mock('../idb', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../idb')>()
  return {
    ...actual,
    putConversationRecord: vi.fn(actual.putConversationRecord),
    putMessageRecord: vi.fn(actual.putMessageRecord),
  }
})

import { deriveAgeIdentityFromRootKey } from '../../auth/age-identity'
import { createAgeCodec } from '../age-codec'
import { toCiphertextBase64, type EncryptionCodec } from '../codec'
import {
  clearAll,
  getAllConversationRecordKeys,
  getAllMessageRecordKeys,
  getConversationRecord,
  getMessageRecord,
  putConversationRecord,
  putMessageRecord,
  setActiveCredentialId,
} from '../idb'
import type { ConversationRecord, MessageRecord } from '../schema'
import {
  deleteMirrorDb,
  enqueueTombstone,
  getPushState,
  putPushState,
  setActiveMirrorCredential,
} from './bookkeeping'
import { bucketFor, MIRROR_ROOT } from './paths'
import { runPullPass, type PullContext } from './pull'
import { cheapFingerprint, mintTombstoneStamp, runPushPass, type PushContext } from './push'
import { sealEnvelope } from './envelope'
import { messagePath } from './paths'
import { MIRROR_FORMAT, MIRROR_VERSION } from './types'
import { createFakeFs, type FakeFs } from './test-helpers'

// One passkey across both devices — the property the whole feature rests on.
// The credentialIds differ because they stand in for two separate browser
// profiles (and a synced passkey can surface different
// credentialIds across authenticators), but the derived keys are identical,
// which is what makes the ciphertext portable.
const ROOT_KEY = new Uint8Array(Array.from({ length: 32 }, (_, i) => (i * 7 + 0x11) & 0xff))
const FOREIGN_ROOT_KEY = new Uint8Array(
  Array.from({ length: 32 }, (_, i) => (i * 13 + 0x55) & 0xff),
)

let fs: FakeFs
let mirrorCodec: EncryptionCodec
let contentCodec: EncryptionCodec
let clock = 1_700_000_000_000

interface Device {
  cred: string
  deviceId: string
  push: PushContext
  pull: PullContext
}

function makeDevice(cred: string, deviceId: string): Device {
  const now = () => (clock += 1000)
  return {
    cred,
    deviceId,
    push: { codec: mirrorCodec, backend: fs.backend, deviceId, now },
    pull: { codec: mirrorCodec, contentCodec, backend: fs.backend, deviceId, now },
  }
}

/** Switch the process to a device: its IndexedDB and its bookkeeping. */
function use(device: Device): void {
  setActiveCredentialId(device.cred)
  setActiveMirrorCredential(device.cred)
}

let A: Device
let B: Device

function conv(id: string, encrypted: string | Uint8Array = `ct-${id}`): ConversationRecord {
  return {
    id,
    createdAt: '2026-08-01T00:00:00.000Z',
    updatedAt: '2026-08-01T00:00:00.000Z',
    dirty: false,
    encrypted,
  }
}

// Carries model attribution by default — see the note in push.test.ts. A real
// assistant turn always has it, and a fixture that omits it hides every
// bigint-serialisation fault in the whole pipeline.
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

beforeEach(async () => {
  fs = createFakeFs()
  mirrorCodec = await createAgeCodec(deriveAgeIdentityFromRootKey(ROOT_KEY, 'dek.mirror'))
  contentCodec = await createAgeCodec(deriveAgeIdentityFromRootKey(ROOT_KEY, 'dek.content'))
  A = makeDevice('cred-a', 'aaaa0001')
  B = makeDevice('cred-b', 'bbbb0002')
  for (const d of [A, B]) {
    use(d)
    await clearAll()
    await deleteMirrorDb(d.cred)
  }
})

describe('mirror/pull — cross-device history', () => {
  it('carries a chat written on A to B', async () => {
    use(A)
    await putConversationRecord(conv('conv-1'))
    await putMessageRecord(msg('msg-1'))
    await runPushPass(A.push)

    use(B)
    expect(await getAllConversationRecordKeys()).toEqual([])
    const result = await runPullPass(B.pull)

    expect(result.conversationsApplied).toEqual(['conv-1'])
    expect(result.messagesApplied).toBe(1)
    expect(await getAllConversationRecordKeys()).toEqual(['conv-1'])
    expect(await getAllMessageRecordKeys()).toEqual(['msg-1'])
  })

  it('carries the inner ciphertext byte-for-byte, so the same passkey opens it', async () => {
    // The mirror never re-encrypts on the fast path: the record's own
    // `dek.content` blob rides through untouched, exactly as the one-shot
    // backup file does.
    use(A)
    await putMessageRecord(msg('msg-1', 'conv-1', 'inner-ciphertext-verbatim'))
    await runPushPass(A.push)

    use(B)
    await runPullPass(B.pull)
    expect((await getMessageRecord('msg-1'))?.encrypted).toBe('inner-ciphertext-verbatim')
  })

  it('is idempotent — a second pull applies nothing', async () => {
    use(A)
    await putConversationRecord(conv('conv-1'))
    await runPushPass(A.push)

    use(B)
    await runPullPass(B.pull)
    const second = await runPullPass(B.pull)

    expect(second.conversationsApplied).toEqual([])
    expect(second.messagesApplied).toBe(0)
  })

  it('converges both ways', async () => {
    use(A)
    await putConversationRecord(conv('from-a'))
    await runPushPass(A.push)
    use(B)
    await putConversationRecord(conv('from-b'))
    await runPushPass(B.push)

    use(A)
    await runPullPass(A.pull)
    use(B)
    await runPullPass(B.pull)

    use(A)
    expect((await getAllConversationRecordKeys()).sort()).toEqual(['from-a', 'from-b'])
    use(B)
    expect((await getAllConversationRecordKeys()).sort()).toEqual(['from-a', 'from-b'])
  })
})

describe('mirror/pull — mutation propagates', () => {
  it('an edit on B to a message A created replaces A’s copy', async () => {
    // `userMessageEdited` rewrites items in place, so the same message id is
    // legitimately rewritten by a second device.
    use(A)
    await putMessageRecord(msg('msg-1', 'conv-1', 'original'))
    await runPushPass(A.push)

    use(B)
    await runPullPass(B.pull)
    await putMessageRecord(msg('msg-1', 'conv-1', 'edited-on-b'))
    await runPushPass(B.push)

    use(A)
    await runPullPass(A.pull)
    expect((await getMessageRecord('msg-1'))?.encrypted).toBe('edited-on-b')
  })

  it('a compaction’s rewrite of many turns propagates', async () => {
    use(A)
    for (let i = 0; i < 5; i++) await putMessageRecord(msg(`msg-${i}`))
    await runPushPass(A.push)
    use(B)
    await runPullPass(B.pull)

    use(A)
    for (let i = 0; i < 5; i++) {
      await putMessageRecord(msg(`msg-${i}`, 'conv-1', `compacted-${i}`))
    }
    await runPushPass(A.push)

    use(B)
    await runPullPass(B.pull)
    expect((await getMessageRecord('msg-3'))?.encrypted).toBe('compacted-3')
  })
})

describe('mirror/pull — deletion', () => {
  async function deleteConversationOn(device: Device, id: string): Promise<void> {
    // What the tee does: journal the tombstone BEFORE touching IndexedDB, so
    // a crash in between cannot lose the deletion.
    use(device)
    await enqueueTombstone({
      kind: 'conv',
      id,
      at: '2026-08-21T00:00:00.000Z',
      stamp: await mintTombstoneStamp(device.deviceId, (clock += 1000)),
      flushed: false,
      attempts: 0,
    })
    await runPushPass(device.push)
  }

  it('propagates a delete from A to B', async () => {
    use(A)
    await putConversationRecord(conv('conv-1'))
    await putMessageRecord(msg('msg-1'))
    await runPushPass(A.push)
    use(B)
    await runPullPass(B.pull)
    expect(await getAllConversationRecordKeys()).toEqual(['conv-1'])

    await deleteConversationOn(A, 'conv-1')

    use(B)
    const result = await runPullPass(B.pull)
    expect(result.deletedConversations).toEqual(['conv-1'])
    expect(await getAllConversationRecordKeys()).toEqual([])
    // One tombstone covers the whole chat: applying it cascades to messages.
    expect(await getAllMessageRecordKeys()).toEqual([])
  })

  it('a delete beats a concurrent edit on the other device', async () => {
    // Deleting is a privacy action. If the user deletes a chat on their
    // laptop and their desktop then edits it, the chat must stay gone.
    use(A)
    await putConversationRecord(conv('conv-1'))
    await runPushPass(A.push)
    use(B)
    await runPullPass(B.pull)

    await deleteConversationOn(A, 'conv-1')

    use(B)
    await putConversationRecord(conv('conv-1', 'edited-after-delete'))
    await runPushPass(B.push)
    await runPullPass(B.pull)

    expect(await getConversationRecord('conv-1')).toBeNull()
  })

  it('removes the deleted chat’s files from the folder, on the device that deleted it', async () => {
    // Deleting is a privacy action. Leaving the ciphertext sitting in the
    // user's Dropbox — and in that provider's version history — after they
    // asked for the chat to be gone undercuts the whole point, even though
    // the bytes are encrypted.
    use(A)
    await putConversationRecord(conv('conv-1'))
    await putMessageRecord(msg('msg-1'))
    await putMessageRecord(msg('msg-2'))
    await runPushPass(A.push)

    const convFile = `${MIRROR_ROOT}/devices/${A.deviceId}/conversations/conv-1.age`
    const msgFile1 = `${MIRROR_ROOT}/devices/${A.deviceId}/messages/${bucketFor('msg-1')}/msg-1.age`
    const msgFile2 = `${MIRROR_ROOT}/devices/${A.deviceId}/messages/${bucketFor('msg-2')}/msg-2.age`
    expect(fs.has(convFile)).toBe(true)
    expect(fs.has(msgFile1)).toBe(true)

    await deleteConversationOn(A, 'conv-1')
    use(A)
    await runPullPass(A.pull)

    expect(fs.has(convFile)).toBe(false)
    // The message files too — one tombstone covers the chat, so nothing else
    // will ever come along to retire these.
    expect(fs.has(msgFile1)).toBe(false)
    expect(fs.has(msgFile2)).toBe(false)
  })

  it('retires files for a chat whose deletion was already settled', async () => {
    // The orphan case. File retirement was added after deletion worked, so a
    // chat deleted before it existed had its deletion marked settled and its
    // files left behind — and every later pass then skipped it precisely
    // because it was settled. Retirement must not be gated on that flag:
    // "local state has converged" and "the bytes are out of the folder" are
    // different questions.
    use(A)
    await putConversationRecord(conv('conv-1'))
    await putMessageRecord(msg('msg-1'))
    await putMessageRecord(msg('msg-2'))
    await runPushPass(A.push)

    const convFile = `${MIRROR_ROOT}/devices/${A.deviceId}/conversations/conv-1.age`
    const msgFile1 = `${MIRROR_ROOT}/devices/${A.deviceId}/messages/${bucketFor('msg-1')}/msg-1.age`
    const msgFile2 = `${MIRROR_ROOT}/devices/${A.deviceId}/messages/${bucketFor('msg-2')}/msg-2.age`

    await deleteConversationOn(A, 'conv-1')
    use(A)
    // Stand in for the old behaviour: the deletion is recorded as fully
    // settled while every file is still sitting in the folder.
    await putPushState({
      recordId: 'conv-1',
      kind: 'conv',
      stamps: { title: '', pinnedAt: '', systemPrompt: '', body: '' },
      pushedFingerprint: 'deleted',
      appliedStamps: { title: '', pinnedAt: '', systemPrompt: '', body: '' },
    })
    expect(fs.has(msgFile1)).toBe(true)

    await runPullPass(A.pull)

    expect(fs.has(convFile)).toBe(false)
    expect(fs.has(msgFile1)).toBe(false)
    expect(fs.has(msgFile2)).toBe(false)
  })

  it('leaves no empty messages/xx directories behind', async () => {
    // The folder is something the user opens in Finder. A scatter of empty
    // fanout buckets after deleting a chat reads as the delete not having
    // worked, even though every file is gone.
    use(A)
    await putConversationRecord(conv('conv-1'))
    await putMessageRecord(msg('msg-1'))
    await putMessageRecord(msg('msg-2'))
    await runPushPass(A.push)

    const bucketDir = `${MIRROR_ROOT}/devices/${A.deviceId}/messages/${bucketFor('msg-1')}`
    expect(fs.paths().some((p) => p.startsWith(bucketDir))).toBe(true)

    await deleteConversationOn(A, 'conv-1')
    use(A)
    await runPullPass(A.pull)

    expect(fs.dirs().some((d) => d.startsWith(`${bucketDir}`))).toBe(false)
  })

  it('keeps a bucket that still holds another chat’s messages', async () => {
    // Buckets are shared across conversations, so pruning must be driven by
    // emptiness rather than by the delete.
    use(A)
    await putConversationRecord(conv('conv-1'))
    await putConversationRecord(conv('conv-2'))
    await putMessageRecord(msg('shared-a', 'conv-1'))
    await putMessageRecord(msg('shared-a2', 'conv-2'))
    await runPushPass(A.push)

    // Force both into one bucket by construction: assert only if they collide,
    // otherwise the case under test does not arise.
    const bucketA = bucketFor('shared-a')
    const bucketB = bucketFor('shared-a2')

    await deleteConversationOn(A, 'conv-1')
    use(A)
    await runPullPass(A.pull)

    const survivor = `${MIRROR_ROOT}/devices/${A.deviceId}/messages/${bucketB}/shared-a2.age`
    expect(fs.has(survivor)).toBe(true)
    if (bucketA === bucketB) {
      expect(fs.dirs()).toContain(`${MIRROR_ROOT}/devices/${A.deviceId}/messages/${bucketB}`)
    }
  })

  it('stops sweeping once a deleted chat’s files are gone', async () => {
    // Self-limiting: the sweep works from the push ledger and drops the rows
    // it acts on, so it must not keep doing IO for every chat ever deleted.
    use(A)
    await putConversationRecord(conv('conv-1'))
    await putMessageRecord(msg('msg-1'))
    await runPushPass(A.push)
    await deleteConversationOn(A, 'conv-1')
    use(A)
    await runPullPass(A.pull)

    const settled = await runPullPass(A.pull)
    expect(settled.collected).toBe(0)
  })

  it('removes a peer’s own copies of a chat deleted elsewhere', async () => {
    use(A)
    await putConversationRecord(conv('conv-1'))
    await putMessageRecord(msg('msg-1'))
    await runPushPass(A.push)
    use(B)
    await runPullPass(B.pull)
    // B publishes its own copies by editing.
    await putMessageRecord(msg('msg-1', 'conv-1', 'edited-on-b'))
    await runPushPass(B.push)
    const bMsgFile = `${MIRROR_ROOT}/devices/${B.deviceId}/messages/${bucketFor('msg-1')}/msg-1.age`
    expect(fs.has(bMsgFile)).toBe(true)

    await deleteConversationOn(A, 'conv-1')

    use(B)
    await runPullPass(B.pull)

    expect(fs.has(bMsgFile)).toBe(false)
    // ...but B never reaches into A's subtree to tidy A's files.
    expect(fs.has(`${MIRROR_ROOT}/devices/${A.deviceId}/tombstones/conv-1.age`)).toBe(true)
  })

  it('removes the file for a single message dropped by a regenerate', async () => {
    // Regenerate and edit truncate the turns downstream of the target, which
    // is a per-message deletion rather than a whole-chat one — so it takes
    // the message tombstone path, and those files must go too.
    use(A)
    await putConversationRecord(conv('conv-1'))
    await putMessageRecord(msg('msg-keep'))
    await putMessageRecord(msg('msg-drop'))
    await runPushPass(A.push)
    const dropped = `${MIRROR_ROOT}/devices/${A.deviceId}/messages/${bucketFor('msg-drop')}/msg-drop.age`
    const kept = `${MIRROR_ROOT}/devices/${A.deviceId}/messages/${bucketFor('msg-keep')}/msg-keep.age`

    await enqueueTombstone({
      kind: 'msg',
      id: 'msg-drop',
      conversationId: 'conv-1',
      at: '2026-08-21T00:00:00.000Z',
      stamp: await mintTombstoneStamp(A.deviceId, (clock += 1000)),
      flushed: false,
      attempts: 0,
    })
    await runPushPass(A.push)
    await runPullPass(A.pull)

    expect(fs.has(dropped)).toBe(false)
    expect(fs.has(kept)).toBe(true)
  })

  it('propagates a message delete to a device that only INGESTED the message', async () => {
    // The ordinary case, and the one that matters most: B pulled the message
    // from A and wrote it to IndexedDB. Ingesting is not republishing, so B
    // has NO file of its own in the folder — only A does.
    use(A)
    await putConversationRecord(conv('conv-1'))
    await putMessageRecord(msg('msg-1'))
    await runPushPass(A.push)

    use(B)
    await runPullPass(B.pull)
    expect(await getMessageRecord('msg-1')).not.toBeNull()

    // A deletes the message, exactly as a regenerate or an edit truncation would.
    use(A)
    await enqueueTombstone({
      kind: 'msg',
      id: 'msg-1',
      conversationId: 'conv-1',
      at: '2026-08-21T00:00:00.000Z',
      stamp: await mintTombstoneStamp(A.deviceId, (clock += 1000)),
      flushed: false,
      attempts: 0,
    })
    await runPushPass(A.push)
    await runPullPass(A.pull)

    use(B)
    await runPullPass(B.pull)

    expect(await getMessageRecord('msg-1')).toBeNull()
  })

  it('propagates a CHAT delete to a device that only ingested it', async () => {
    // Same shape, whole conversation. B pulled the chat and holds it in
    // IndexedDB with no file of its own in the folder — ingesting is not
    // republishing. So "no file for this record anywhere" does NOT mean every
    // device has applied the deletion, and a tombstone retired on that basis
    // strands the delete on B forever.
    use(A)
    await putConversationRecord(conv('conv-1'))
    await putMessageRecord(msg('msg-1'))
    await runPushPass(A.push)

    use(B)
    await runPullPass(B.pull)
    expect(await getConversationRecord('conv-1')).not.toBeNull()

    await deleteConversationOn(A, 'conv-1')
    use(A)
    await runPullPass(A.pull)

    use(B)
    await runPullPass(B.pull)

    expect(await getConversationRecord('conv-1')).toBeNull()
    expect(await getMessageRecord('msg-1')).toBeNull()
  })

  it('KEEPS the tombstone permanently, because a stale copy may still act on it', async () => {
    // Tombstones are not collected. The tempting rule — retire one once no
    // FILE for its record exists anywhere — is unsound here, and was briefly
    // implemented before this test existed.
    //
    // Why it is unsound: ingesting is not republishing. A device that pulled
    // a record holds it in IndexedDB with no file of its own in the folder,
    // so "no file anywhere" says nothing about whether that device has
    // applied the deletion. Retiring the tombstone on that basis strands the
    // delete on every device that had only ingested the record — which is the
    // ordinary case, not an edge one.
    use(A)
    await putConversationRecord(conv('conv-1'))
    await putMessageRecord(msg('msg-1'))
    await runPushPass(A.push)

    await deleteConversationOn(A, 'conv-1')
    use(A)
    await runPullPass(A.pull)
    await runPullPass(A.pull)

    expect(fs.has(`${MIRROR_ROOT}/devices/${A.deviceId}/tombstones/conv-1.age`)).toBe(true)
  })

  it('keeps the tombstone even once every record file is gone', async () => {
    // The specific condition that looked safe: no copy of the record remains
    // in the folder at all. A peer that ingested it still has it locally.
    use(A)
    await putConversationRecord(conv('conv-1'))
    await runPushPass(A.push)
    use(B)
    await runPullPass(B.pull)

    await deleteConversationOn(A, 'conv-1')
    use(A)
    await runPullPass(A.pull)

    const tombstone = `${MIRROR_ROOT}/devices/${A.deviceId}/tombstones/conv-1.age`
    expect(fs.paths().filter((p) => p.includes('/conversations/'))).toEqual([])
    expect(fs.has(tombstone)).toBe(true)
  })

  it('never touches a peer’s tombstone file', async () => {
    // One writer per file: A applies B's tombstone but must not remove it.
    // Only B may write inside B's subtree.
    use(B)
    await putConversationRecord(conv('conv-9'))
    await runPushPass(B.push)
    await deleteConversationOn(B, 'conv-9')

    use(A)
    await runPullPass(A.pull)
    await runPullPass(A.pull)

    expect(fs.has(`${MIRROR_ROOT}/devices/${B.deviceId}/tombstones/conv-9.age`)).toBe(true)
  })

  it('does NOT delete a local record merely absent from the folder', async () => {
    // The symmetric half of the push rule. A peer that has not finished
    // syncing looks exactly like this, and so does a folder that is still
    // replicating — neither is intent.
    use(B)
    await putConversationRecord(conv('only-on-b'))
    await putMessageRecord(msg('msg-only-b', 'only-on-b'))

    const result = await runPullPass(B.pull)

    expect(result.deletedConversations).toEqual([])
    expect(await getConversationRecord('only-on-b')).not.toBeNull()
    expect(await getMessageRecord('msg-only-b')).not.toBeNull()
  })

  it('does not resurrect a deleted chat when a stale copy is still in the folder', async () => {
    use(A)
    await putConversationRecord(conv('conv-1'))
    await runPushPass(A.push)
    await deleteConversationOn(A, 'conv-1')

    use(B)
    // B sees A's record file AND A's tombstone in the same pass.
    await runPullPass(B.pull)
    expect(await getConversationRecord('conv-1')).toBeNull()

    // And still gone on a later pass.
    await runPullPass(B.pull)
    expect(await getConversationRecord('conv-1')).toBeNull()
  })
})

describe('mirror/pull — concurrent edits to one conversation', () => {
  it('a rename on A and a pin on B both survive', async () => {
    // Neither `conversationRenamed` nor `conversationPinned` bumps
    // `updatedAt`, so this is precisely the case a naive last-write-wins
    // loses. Both fields ride inside the sealed blob, so reconciling them is
    // the one path that opens it.
    use(A)
    const base = await sealConversation('Original title', null)
    await putConversationRecord(base)
    await runPushPass(A.push)

    use(B)
    await runPullPass(B.pull)

    // A renames.
    use(A)
    await putConversationRecord(await sealConversation('Renamed on A', null))
    await runPushPass(A.push, { changed: new Map([['conv-1', ['title']]]) })

    // B pins, concurrently, without seeing the rename.
    use(B)
    await putConversationRecord(
      await sealConversation('Original title', '2026-08-21T10:00:00.000Z'),
    )
    await runPushPass(B.push, { changed: new Map([['conv-1', ['pinnedAt']]]) })

    // Either device reconciles to the union.
    use(B)
    await runPullPass(B.pull)
    const merged = await getConversationRecord('conv-1')
    const opened = await openConversation(merged!)
    expect(opened.title).toBe('Renamed on A')
    expect(opened.pinnedAt).toBe('2026-08-21T10:00:00.000Z')
  })

  // The chat's connectors have no register of their own: they ride `body`.
  it('connectors switched on at A and a rename at B both survive', async () => {
    vi.stubEnv('VITE_ZS_CONNECTORS', '1')
    try {
      use(A)
      await putConversationRecord(await sealConversation('Original title', null))
      await runPushPass(A.push)
      use(B)
      await runPullPass(B.pull)

      use(A)
      await putConversationRecord(
        await sealConversation('Original title', null, { activeConnectors: ['notion'] }),
      )
      await runPushPass(A.push, { changed: new Map([['conv-1', ['body']]]) })

      use(B)
      await putConversationRecord(await sealConversation('Renamed on B', null))
      await runPushPass(B.push, { changed: new Map([['conv-1', ['title']]]) })

      await runPullPass(B.pull)
      const opened = await openConversation((await getConversationRecord('conv-1'))!)
      expect(opened.title).toBe('Renamed on B')
      expect(opened.activeConnectors).toEqual(['notion'])
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it('republishes the union so the split collapses instead of recurring', async () => {
    // The GC safety argument depends on this: the merged copy carries the
    // per-register maxima, so it dominates both parents and makes them
    // collectable. Without the republish neither parent is ever dominated,
    // files accumulate per split, and every fresh device redoes the
    // decrypt-merge — the mirror's only cleartext path — instead of reading
    // one authoritative copy.
    use(A)
    await putConversationRecord(await sealConversation('Original', null))
    await runPushPass(A.push)
    use(B)
    await runPullPass(B.pull)

    use(A)
    await putConversationRecord(await sealConversation('Renamed on A', null))
    await runPushPass(A.push, { changed: new Map([['conv-1', ['title']]]) })
    use(B)
    await putConversationRecord(await sealConversation('Original', '2026-08-21T10:00:00.000Z'))
    await runPushPass(B.push, { changed: new Map([['conv-1', ['pinnedAt']]]) })

    await runPullPass(B.pull)

    // B wrote the union into its OWN subtree, carrying the per-register
    // maxima, so no register's maximum is left held only by a parent.
    expect(fs.has(`${MIRROR_ROOT}/devices/${B.deviceId}/conversations/conv-1.age`)).toBe(true)

    // A converges on the same union...
    use(A)
    const onA = await runPullPass(A.pull)
    expect(onA.conversationsApplied).toEqual(['conv-1'])
    expect((await openConversation((await getConversationRecord('conv-1'))!)).title).toBe(
      'Renamed on A',
    )

    // ...and the split COLLAPSES: neither device keeps re-merging or
    // re-publishing on later passes. (Both copies now carry identical maxima,
    // so neither strictly dominates and neither is collectable — which is the
    // strictness rule doing its job, not a leak.)
    const onASettled = await runPullPass(A.pull)
    expect(onASettled.conversationsApplied).toEqual([])
    use(B)
    const onBSettled = await runPullPass(B.pull)
    expect(onBSettled.conversationsApplied).toEqual([])
  })
})

describe('mirror/pull — garbage collecting our own copies', () => {
  it('retires our copy once a peer’s dominates it', async () => {
    use(A)
    await putConversationRecord(conv('conv-1'))
    await runPushPass(A.push)
    use(B)
    await runPullPass(B.pull)
    await putConversationRecord(conv('conv-1', 'newer-on-b'))
    await runPushPass(B.push)

    use(A)
    const result = await runPullPass(A.pull)

    expect(result.collected).toBeGreaterThan(0)
    expect(fs.has(`${MIRROR_ROOT}/devices/${A.deviceId}/conversations/conv-1.age`)).toBe(false)
    expect(fs.has(`${MIRROR_ROOT}/devices/${B.deviceId}/conversations/conv-1.age`)).toBe(true)
  })

  it('NEVER retires our copy when it is the one that dominates', async () => {
    // The dangerous inverse. Collecting here would delete the file holding
    // the maximum for every register, and push would not republish it —
    // `pushedFingerprint` still matches — so the newest copy of the
    // conversation would simply vanish from the folder until the next edit.
    use(A)
    await putConversationRecord(conv('conv-1'))
    await runPushPass(A.push)
    use(B)
    await runPullPass(B.pull)

    // B is now strictly ahead of A.
    await putConversationRecord(conv('conv-1', 'newest-on-b'))
    await runPushPass(B.push)
    const ownPath = `${MIRROR_ROOT}/devices/${B.deviceId}/conversations/conv-1.age`
    expect(fs.has(ownPath)).toBe(true)

    const result = await runPullPass(B.pull)

    expect(fs.has(ownPath)).toBe(true)
    expect(result.conversationsApplied).not.toContain('conv-1')
    expect((await getConversationRecord('conv-1'))?.encrypted).toBe('newest-on-b')
  })
})

describe('mirror/pull — clock', () => {
  it('folds peers’ stamps forward so a slow-clocked device can still publish', async () => {
    // Without this a device whose clock lags stamps every post-pull edit
    // below what it just read, and last-write-wins discards those edits
    // permanently — invisible rather than merely losing a race.
    const fast = makeDevice('cred-fast', 'ffff0001')
    const slow = makeDevice('cred-slow', 'ssss0002')
    fast.push.now = () => 9_000_000_000
    slow.push.now = () => 1_000
    slow.pull.now = () => 1_000

    use(fast)
    await clearAll()
    await deleteMirrorDb(fast.cred)
    await putConversationRecord(conv('conv-1', 'from-fast'))
    await runPushPass(fast.push)

    use(slow)
    await clearAll()
    await deleteMirrorDb(slow.cred)
    await runPullPass(slow.pull)
    await putConversationRecord(conv('conv-1', 'edited-on-slow'))
    await runPushPass(slow.push)

    // The slow device's edit must now beat the fast device's stamp.
    use(fast)
    await runPullPass(fast.pull)
    expect((await getConversationRecord('conv-1'))?.encrypted).toBe('edited-on-slow')
  })
})

describe('mirror/pull — resilience', () => {
  it('reports an unreachable folder rather than an empty one', async () => {
    use(A)
    await putConversationRecord(conv('conv-1'))
    await runPushPass(A.push)
    use(B)
    fs.unmount()

    const result = await runPullPass(B.pull)

    expect(result.reachable).toBe(false)
    expect(result.conversationsApplied).toEqual([])
  })

  it('skips a torn half-replicated file and heals when it completes', async () => {
    use(A)
    await putConversationRecord(conv('conv-1'))
    const path = `${MIRROR_ROOT}/devices/${A.deviceId}/conversations/conv-1.age`
    fs.truncateNextClose(path)
    await runPushPass(A.push)

    use(B)
    const first = await runPullPass(B.pull)
    expect(first.unreadable).toBe(1)
    expect(await getConversationRecord('conv-1')).toBeNull()

    // The sync client finishes writing; the bytes change, so it is retried.
    use(A)
    await putConversationRecord(conv('conv-1', 'ct-complete'))
    await runPushPass(A.push)

    use(B)
    const second = await runPullPass(B.pull)
    expect(second.conversationsApplied).toEqual(['conv-1'])
  })

  it('skips another account’s files, which is what lets two profiles share a folder', async () => {
    const foreignCodec = await createAgeCodec(
      deriveAgeIdentityFromRootKey(FOREIGN_ROOT_KEY, 'dek.mirror'),
    )
    const foreign = makeDevice('cred-foreign', 'ffff0003')
    use(foreign)
    await putConversationRecord(conv('their-conv'))
    await runPushPass({ ...foreign.push, codec: foreignCodec })

    use(B)
    const result = await runPullPass(B.pull)

    expect(result.unreadable).toBeGreaterThan(0)
    expect(await getConversationRecord('their-conv')).toBeNull()
  })

  it('does not re-read the contents of files whose size and mtime have not changed', async () => {
    // Enumerating still stats every entry — that is unavoidable and cheap.
    // What must not happen is pulling the bytes again: a message blob carries
    // a pasted image inline at up to 20 MB, so re-reading an archive on every
    // poll would be pathological.
    use(A)
    for (let i = 0; i < 5; i++) await putMessageRecord(msg(`msg-${i}`))
    await runPushPass(A.push)

    use(B)
    await runPullPass(B.pull)
    fs.resetStats()

    await runPullPass(B.pull)

    // Only the peer's tiny head file is re-read; the five records are served
    // from the scan cache.
    expect(fs.stats().reads).toBe(1)
    expect(fs.stats().stats).toBeGreaterThan(1)
  })

  it('re-reads when the size changes but the mtime does not', async () => {
    // rsync-style clients preserve the source mtime across a replication, so
    // "mtime moved" is not a reliable freshness signal on its own. Freshness
    // must require BOTH to be unchanged.
    use(A)
    await putMessageRecord(msg('msg-1'))
    await runPushPass(A.push)
    use(B)
    await runPullPass(B.pull)

    const path = `${MIRROR_ROOT}/devices/${A.deviceId}/messages/${bucketFor('msg-1')}/msg-1.age`
    const original = fs.read(path)!
    fs.writeKeepingMtime(path, `${original} `)

    const result = await runPullPass(B.pull)
    expect(result.filesRead).toBeGreaterThan(0)
  })

  it('re-reads when the mtime changes but the size does not', async () => {
    // The mirror image: an AGE re-seal of a same-length plaintext — a rename
    // to an equally long title, a pinnedAt toggle — leaves the ciphertext the
    // same length while the bytes differ entirely.
    use(A)
    await putMessageRecord(msg('msg-1', 'conv-1', 'aaaa'))
    await runPushPass(A.push)
    use(B)
    await runPullPass(B.pull)

    use(A)
    await putMessageRecord(msg('msg-1', 'conv-1', 'bbbb'))
    await runPushPass(A.push)

    use(B)
    const result = await runPullPass(B.pull)
    expect(result.filesRead).toBeGreaterThan(0)
    // `bbbb` is canonical base64, so the puller's ingress normalisation stores
    // it as bytes; compare in the wire shape.
    expect(toCiphertextBase64((await getMessageRecord('msg-1'))!.encrypted)).toBe('bbbb')
  })

  it('re-reads a file once its bytes actually change', async () => {
    use(A)
    await putMessageRecord(msg('msg-1'))
    await runPushPass(A.push)
    use(B)
    await runPullPass(B.pull)

    use(A)
    await putMessageRecord(msg('msg-1', 'conv-1', 'changed'))
    await runPushPass(A.push)

    use(B)
    fs.resetStats()
    const result = await runPullPass(B.pull)

    expect(result.filesRead).toBeGreaterThan(0)
    expect((await getMessageRecord('msg-1'))?.encrypted).toBe('changed')
  })
})

describe('mirror/pull — in-flight streams', () => {
  it('never ingests into a conversation that is streaming on this device', async () => {
    // A remote record landing under a running stream is the ugliest race
    // available — the turn in progress would be rewritten beneath itself.
    use(A)
    await putConversationRecord(conv('conv-1'))
    await putMessageRecord(msg('msg-1'))
    await runPushPass(A.push)

    use(B)
    const result = await runPullPass(B.pull, { busyConversationIds: new Set(['conv-1']) })

    expect(result.skippedBusy).toContain('conv-1')
    expect(await getConversationRecord('conv-1')).toBeNull()
    // The MESSAGE half is the half that matters — "the turn in progress would
    // be rewritten beneath itself" is about message records, not the
    // conversation row. Asserted separately because `skippedBusy` already
    // carries the id from the conversation loop, so it cannot witness this.
    expect(await getMessageRecord('msg-1')).toBeNull()
    expect(result.messagesApplied).toBe(0)

    // Deferred, not dropped: the next pass picks it up.
    const later = await runPullPass(B.pull)
    expect(later.conversationsApplied).toEqual(['conv-1'])
    expect(later.messagesApplied).toBe(1)
  })
})

describe('mirror/pull — conflict copies', () => {
  it('sweeps a conflict copy of our own file', async () => {
    use(A)
    await putConversationRecord(conv('conv-1'))
    await runPushPass(A.push)
    const own = `${MIRROR_ROOT}/devices/${A.deviceId}/conversations/conv-1.age`
    const forked = fs.makeConflictCopy(own)
    expect(fs.has(forked)).toBe(true)

    const result = await runPullPass(A.pull)

    expect(result.conflictCopiesSwept).toBe(1)
    expect(fs.has(forked)).toBe(false)
    expect(fs.has(own)).toBe(true)
  })

  it('leaves a peer’s conflict copy alone', async () => {
    // We never write outside our own subtree, and deleting a peer's file
    // would break the one-writer-per-file invariant the layout depends on.
    use(A)
    await putConversationRecord(conv('conv-1'))
    await runPushPass(A.push)
    const forked = fs.makeConflictCopy(
      `${MIRROR_ROOT}/devices/${A.deviceId}/conversations/conv-1.age`,
    )

    use(B)
    await runPullPass(B.pull)

    expect(fs.has(forked)).toBe(true)
  })
})

// The split merge is the mirror's
// only cleartext path: it DECRYPTS both peers' conversation records with the
// content codec before unioning their registers. Byte-intolerance here throws
// inside the merge, so the split never collapses and the two copies keep
// re-merging on every pass forever.
describe('mirror/pull — split merge over legacy string-shaped records', () => {
  // Without the assertions the helper can be neutered to return the bytes
  // unchanged and the whole legacy-shape suite stays green — re-testing the
  // native path under a name that claims otherwise.
  async function sealAsLegacyString(title: string, pinnedAt: string | null) {
    const rec = await sealConversation(title, pinnedAt)
    expect(ArrayBuffer.isView(rec.encrypted)).toBe(true)
    const encrypted = base64.encode(rec.encrypted as Uint8Array)
    expect(typeof encrypted).toBe('string')
    return { ...rec, encrypted }
  }

  it('merges a split whose local record is string-shaped', async () => {
    use(A)
    await putConversationRecord(await sealAsLegacyString('Original', null))
    await runPushPass(A.push)
    use(B)
    await runPullPass(B.pull)

    use(A)
    await putConversationRecord(await sealAsLegacyString('Renamed on A', null))
    await runPushPass(A.push, { changed: new Map([['conv-1', ['title']]]) })
    use(B)
    await putConversationRecord(await sealAsLegacyString('Original', '2026-08-21T10:00:00.000Z'))
    await runPushPass(B.push, { changed: new Map([['conv-1', ['pinnedAt']]]) })

    await runPullPass(B.pull)

    // The union carries BOTH registers' maxima — which is only possible if the
    // string-shaped records actually decrypted.
    const merged = await openConversation((await getConversationRecord('conv-1'))!)
    expect(merged.title).toBe('Renamed on A')
    expect(merged.pinnedAt).toBe('2026-08-21T10:00:00.000Z')

    // ...and the split still COLLAPSES rather than recurring every pass.
    expect((await runPullPass(B.pull)).conversationsApplied).toEqual([])
  })
})

// ─── helpers that need the content codec ────────────────────────────

async function sealConversation(
  title: string,
  pinnedAt: string | null,
  extra: { activeConnectors?: readonly ('linear' | 'notion' | 'folder')[] } = {},
): Promise<ConversationRecord> {
  const { encryptConversation } = await import('../index')
  return encryptConversation(contentCodec, {
    ...extra,
    id: 'conv-1',
    createdAt: '2026-08-01T00:00:00.000Z',
    updatedAt: '2026-08-01T00:00:00.000Z',
    dirty: false,
    title,
    systemPrompt: '',
    developerContext: '',
    pinnedAt,
    streamingMessageId: null,
    onDevicePhase: null,
    reserveConfirmedAt: null,
    compactionInProgress: false,
    completedSinceLastView: false,
  })
}

async function openConversation(record: ConversationRecord) {
  const { decryptConversation } = await import('../index')
  return decryptConversation(contentCodec, record)
}

// The envelope carries base64 by
// format; the store holds bytes. Converting at apply time is what keeps peers
// from re-seeding the legacy shape into a converging store — and the
// fingerprint recorded for the applied record has to be taken over the row
// as stored, or the puller's own next push pass republishes every record it
// just received.
describe('mirror/pull — ingress normalisation', () => {
  function bytesOf(length: number, seed = 5): Uint8Array {
    return Uint8Array.from({ length }, (_, i) => (i * 37 + seed) & 0xff)
  }

  it('stores a peer’s base64 record as bytes, and does not push it back', async () => {
    const convBytes = bytesOf(300, 1)
    const msgBytes = bytesOf(300, 2)
    use(A)
    await putConversationRecord(conv('conv-1', base64.encode(convBytes)))
    await putMessageRecord(msg('msg-1', 'conv-1', base64.encode(msgBytes)))
    await runPushPass(A.push)

    use(B)
    const applied = await runPullPass(B.pull)
    expect(applied.conversationsApplied).toEqual(['conv-1'])
    expect(applied.messagesApplied).toBe(1)

    const landedConv = (await getConversationRecord('conv-1'))!.encrypted
    const landedMsg = (await getMessageRecord('msg-1'))!.encrypted
    expect(ArrayBuffer.isView(landedConv)).toBe(true)
    expect(ArrayBuffer.isView(landedMsg)).toBe(true)
    expect(Array.from(landedConv as Uint8Array)).toEqual(Array.from(convBytes))
    expect(Array.from(landedMsg as Uint8Array)).toEqual(Array.from(msgBytes))

    // The ledger holds the fingerprint of the row AS STORED — not of the base64
    // form the envelope carried. Asserted directly: push's legacy-form fallback
    // would otherwise mask a wrong stamp with a silent re-stamp on the next
    // pass, and "no re-push" alone cannot tell the two apart.
    expect((await getPushState('conv-1'))!.pushedFingerprint).toBe(
      cheapFingerprint((await getConversationRecord('conv-1'))!),
    )
    expect((await getPushState('msg-1'))!.pushedFingerprint).toBe(
      cheapFingerprint((await getMessageRecord('msg-1'))!),
    )
    // The retirement sweep finds a message by this link when its conversation
    // is later deleted on a peer.
    expect((await getPushState('msg-1'))!.conversationId).toBe('conv-1')

    fs.resetStats()
    const pushed = await runPushPass(B.push)
    expect(pushed.conversationsPushed).toBe(0)
    expect(pushed.messagesPushed).toBe(0)
    expect(fs.stats().writes).toBe(0)
  })

  // The ledger is written AFTER the row: a ledger that says "applied" for a
  // row that never landed would make push skip the record forever and pull
  // consider it settled.
  it('records nothing in the ledger when storing a peer’s message fails', async () => {
    use(A)
    await putConversationRecord(conv('conv-1'))
    await putMessageRecord(msg('msg-1'))
    await runPushPass(A.push)

    use(B)
    vi.mocked(putMessageRecord).mockRejectedValueOnce(new Error('store closed'))
    await runPullPass(B.pull).catch(() => undefined)
    expect(putMessageRecord).toHaveBeenCalled()
    expect(await getMessageRecord('msg-1')).toBeNull()
    expect(await getPushState('msg-1')).toBeUndefined()
  })

  it('records nothing in the ledger when storing a peer’s conversation fails', async () => {
    use(A)
    await putConversationRecord(conv('conv-1'))
    await runPushPass(A.push)

    use(B)
    vi.mocked(putConversationRecord).mockRejectedValueOnce(new Error('store closed'))
    await runPullPass(B.pull).catch(() => undefined)
    expect(putConversationRecord).toHaveBeenCalled()
    expect(await getConversationRecord('conv-1')).toBeNull()
    expect(await getPushState('conv-1')).toBeUndefined()
  })

  it('normalises the winner of a split merge as well', async () => {
    use(A)
    await putConversationRecord(await sealConversation('Original', null))
    await runPushPass(A.push)
    use(B)
    await runPullPass(B.pull)
    use(A)
    await putConversationRecord(await sealConversation('Renamed on A', null))
    await runPushPass(A.push, { changed: new Map([['conv-1', ['title']]]) })
    use(B)
    await putConversationRecord(await sealConversation('Original', '2026-08-21T10:00:00.000Z'))
    await runPushPass(B.push, { changed: new Map([['conv-1', ['pinnedAt']]]) })
    await runPullPass(B.pull)
    expect(ArrayBuffer.isView((await getConversationRecord('conv-1'))!.encrypted)).toBe(true)
  })

  // Verbatim, not a throw: a throw here escapes the pass, and the scan cache
  // only shields `openEnvelope` failures, so the same file would wedge the
  // mirror on every pass. The record fails closed at decrypt as it always did.
  it('keeps a peer record whose ciphertext is not base64 verbatim, without aborting the pass', async () => {
    use(A)
    await putConversationRecord(conv('conv-1', 'not base64!'))
    await putMessageRecord(msg('msg-1', 'conv-1', 'also not base64'))
    await runPushPass(A.push)

    use(B)
    const applied = await runPullPass(B.pull)
    expect(applied.conversationsApplied).toEqual(['conv-1'])
    expect(applied.messagesApplied).toBe(1)
    expect((await getConversationRecord('conv-1'))!.encrypted).toBe('not base64!')
    expect((await getMessageRecord('msg-1'))!.encrypted).toBe('also not base64')

    const pushed = await runPushPass(B.push)
    expect(pushed.conversationsPushed + pushed.messagesPushed).toBe(0)
  })
})

describe('mirror/pull — message idempotence', () => {
  it('neither re-stores nor re-counts a message on a repeat pull', async () => {
    use(A)
    await putConversationRecord(conv('conv-1'))
    await putMessageRecord(msg('msg-1'))
    await runPushPass(A.push)

    use(B)
    await runPullPass(B.pull)
    vi.mocked(putMessageRecord).mockClear()
    const second = await runPullPass(B.pull)
    expect(second.messagesApplied).toBe(0)
    expect(putMessageRecord).not.toHaveBeenCalled()
  })
})

describe('mirror/pull — candidate hygiene', () => {
  it('retires nothing of ours when a peer dominates a conversation we never published', async () => {
    use(A)
    await putConversationRecord(conv('conv-1'))
    await runPushPass(A.push)

    use(B)
    const removeFile = vi.spyOn(B.pull.backend, 'removeFile')
    try {
      const result = await runPullPass(B.pull)
      expect(result.conversationsApplied).toEqual(['conv-1'])
      expect(result.collected).toBe(0)
      expect(removeFile).not.toHaveBeenCalled()
    } finally {
      removeFile.mockRestore()
    }
  })

  it('refuses a message envelope whose record has no conversationId', async () => {
    use(A)
    await putConversationRecord(conv('conv-1'))
    await putMessageRecord(msg('msg-1'))
    await runPushPass(A.push)
    const stamps = (await getPushState('msg-1'))!.stamps
    const { conversationId: _dropped, ...orphan } = msg('msg-1')
    const sealed = await sealEnvelope(mirrorCodec, {
      f: MIRROR_FORMAT,
      v: MIRROR_VERSION,
      kind: 'msg',
      deviceId: A.deviceId,
      stamps: stamps as { body: string },
      record: orphan as unknown as MessageRecord,
    })
    fs.writeBytes(messagePath(A.deviceId, 'msg-1').join('/'), sealed)

    use(B)
    const result = await runPullPass(B.pull)
    expect(result.conversationsApplied).toEqual(['conv-1'])
    expect(result.messagesApplied).toBe(0)
    expect(await getMessageRecord('msg-1')).toBeNull()
    expect(await getPushState('msg-1')).toBeUndefined()
  })
})
