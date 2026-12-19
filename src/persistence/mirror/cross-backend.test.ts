import 'fake-indexeddb/auto'
import { base64 } from '@scure/base'

import { beforeEach, describe, expect, it } from 'vitest'

import { deriveAgeIdentityFromRootKey } from '../../auth/age-identity'
import { createAgeCodec } from '../age-codec'
import { toCiphertextBase64, type EncryptionCodec } from '../codec'
import {
  clearAll,
  deleteConversationRecord,
  getAllConversationRecordKeys,
  getConversationRecord,
  putConversationRecord,
  putMessageRecord,
  setActiveCredentialId,
} from '../idb'
import type { ConversationRecord, MessageRecord } from '../schema'
import type { MirrorBackend } from './backend'
import { FsAccessBackend } from './backends/fs-access'
import { createFakeBucket, type FakeBucket } from './backends/s3/fake-bucket'
import { S3Backend } from './backends/s3'
import {
  deleteMirrorDb,
  enqueueTombstone,
  resetFolderState,
  setActiveMirrorCredential,
} from './bookkeeping'
import { runPullPass, type PullContext } from './pull'
import { mintTombstoneStamp, runPushPass, type PushContext } from './push'
import { createFakeFs } from './test-helpers'

// Two devices on DIFFERENT transports, one shared tree.
//
// This is the property the whole port exists for, and the one no single-backend
// test can show: the folder backend and the bucket backend are not merely each
// self-consistent, they are interchangeable. A user can keep one machine on a
// Dropbox folder and their phone on a bucket, and the two converge — which is
// only true if `paths.ts`, `types.ts` and `envelope.ts` really are storage-
// neutral rather than incidentally shaped by the filesystem.
//
// The trick that makes it testable: the fake bucket and the fake volume are
// separate stores, so a shared tree is modelled by mirroring writes between
// them (`sync()`), exactly as a sync client or a second device would.

const ROOT_KEY = new Uint8Array(Array.from({ length: 32 }, (_, i) => (i * 7 + 0x11) & 0xff))

let mirrorCodec: EncryptionCodec
let contentCodec: EncryptionCodec
let clock = 1_700_000_000_000

let fsVolume: ReturnType<typeof createFakeFs>
let bucket: FakeBucket

interface Device {
  cred: string
  deviceId: string
  push: PushContext
  pull: PullContext
}

function makeDevice(cred: string, deviceId: string, backend: MirrorBackend): Device {
  const now = () => (clock += 1000)
  return {
    cred,
    deviceId,
    push: { codec: mirrorCodec, backend, deviceId, now },
    pull: { codec: mirrorCodec, contentCodec, backend, deviceId, now },
  }
}

function use(device: Device): void {
  setActiveCredentialId(device.cred)
  setActiveMirrorCredential(device.cred)
}

function conv(id: string, encrypted = `ct-${id}`): ConversationRecord {
  return {
    id,
    createdAt: '2026-08-01T00:00:00.000Z',
    updatedAt: '2026-08-01T00:00:00.000Z',
    dirty: false,
    encrypted,
  }
}

function msg(id: string, conversationId = 'conv-1'): MessageRecord {
  return {
    id,
    conversationId,
    role: 'assistant',
    createdAt: '2026-08-01T00:00:00.000Z',
    terminalReason: 'completed-clean',
    dirty: false,
    encrypted: `ct-${id}`,
    // Carries a uint64 operatorId on purpose: a fixture without it hides every
    // bigint-serialisation fault in the pipeline, and this path crosses JSON.
    model: { operatorId: 18_446_744_073_709_551_557n, modelId: 'gpt-x' },
  }
}

/**
 * Replicate every object both ways, the way a sync client does.
 *
 * Deliberately additive — it never deletes. Absence is not deletion anywhere
 * in this system, and a "syncer" that propagated absence would quietly do the
 * one thing the design forbids, making the test assert a behaviour the real
 * thing must never have.
 */
function sync(): void {
  for (const path of fsVolume.paths()) {
    const bytes = fsVolume.readBytes(path)
    if (bytes && !bucket.has(path)) bucket.put(path, bytes)
  }
  for (const key of bucket.keys()) {
    const bytes = bucket.get(key)
    // Bytes, never text. AGE ciphertext is binary; decoding it as UTF-8 and
    // re-encoding replaces every invalid byte with U+FFFD, after which the
    // seal no longer authenticates and the record silently reads as
    // unreadable — which looks exactly like the transports disagreeing.
    if (bytes && !fsVolume.has(key)) fsVolume.writeBytes(key, bytes)
  }
}

let A: Device
let B: Device

beforeEach(async () => {
  fsVolume = createFakeFs('ZeroSignal')
  bucket = createFakeBucket()
  mirrorCodec = await createAgeCodec(deriveAgeIdentityFromRootKey(ROOT_KEY, 'dek.mirror'))
  contentCodec = await createAgeCodec(deriveAgeIdentityFromRootKey(ROOT_KEY, 'dek.content'))

  // A writes to a folder; B writes to a bucket. Same passkey, so the derived
  // keys are identical and the ciphertext is portable by construction.
  A = makeDevice('cred-a', 'aaaa0001', new FsAccessBackend(fsVolume.root))
  B = makeDevice(
    'cred-b',
    'bbbb0002',
    new S3Backend(
      {
        endpoint: 'https://s3.filebase.io',
        region: 'auto',
        bucket: 'test-bucket',
        accessKeyId: 'AKID',
        secretAccessKey: 'SECRET',
      },
      bucket.fetch,
      () => new Date('2026-08-21T00:00:00.000Z'),
    ),
  )

  for (const d of [A, B]) {
    use(d)
    await clearAll()
    await deleteMirrorDb(d.cred)
  }
})

describe('mirror — a folder device and a bucket device converge', () => {
  it('carries a conversation from the folder to the bucket', async () => {
    use(A)
    await putConversationRecord(conv('conv-1'))
    await runPushPass(A.push)

    sync()

    use(B)
    const result = await runPullPass(B.pull)
    expect(result.reachable).toBe(true)
    expect(result.conversationsApplied).toEqual(['conv-1'])
    expect((await getConversationRecord('conv-1'))?.encrypted).toBe('ct-conv-1')
  })

  it('carries a conversation from the bucket to the folder', async () => {
    use(B)
    await putConversationRecord(conv('conv-2'))
    await runPushPass(B.push)

    sync()

    use(A)
    await runPullPass(A.pull)
    expect((await getConversationRecord('conv-2'))?.encrypted).toBe('ct-conv-2')
  })

  it('writes the SAME tree from both transports', async () => {
    // The load-bearing claim. If the two backends laid out their keys even
    // slightly differently, each would sync happily with itself and neither
    // would ever see the other's records — and every test above could still
    // pass by moving bytes through `sync()`.
    use(A)
    await putConversationRecord(conv('conv-1'))
    await putMessageRecord(msg('msg-1'))
    await runPushPass(A.push)
    const fromFolder = fsVolume.paths().map((p) => p.replace('aaaa0001', '<device>'))

    use(B)
    await putConversationRecord(conv('conv-1'))
    await putMessageRecord(msg('msg-1'))
    await runPushPass(B.push)
    const fromBucket = bucket.keys().map((k) => k.replace('bbbb0002', '<device>'))

    expect(fromBucket).toEqual(fromFolder)
  })

  it('moves a message with its uint64 operator id intact across transports', async () => {
    // The record crosses JSON on both sides. A bigint that survives one
    // backend and not the other would show up here and nowhere else.
    use(A)
    await putConversationRecord(conv('conv-1'))
    await putMessageRecord(msg('msg-1'))
    await runPushPass(A.push)

    sync()

    use(B)
    const result = await runPullPass(B.pull)
    expect(result.messagesApplied).toBe(1)
  })

  it('propagates a deletion from the bucket to the folder', async () => {
    // Tombstones are the only thing that removes anything, so a delete that
    // does not cross the transport boundary leaves the chat resurrected on
    // the other device at the next pass.
    use(A)
    await putConversationRecord(conv('conv-1'))
    await runPushPass(A.push)
    sync()
    use(B)
    await runPullPass(B.pull)
    expect(await getAllConversationRecordKeys()).toContain('conv-1')

    await enqueueTombstone({
      kind: 'conv',
      id: 'conv-1',
      at: '2026-08-02T00:00:00.000Z',
      stamp: await mintTombstoneStamp(B.deviceId, clock),
      flushed: false,
      attempts: 0,
    })
    await runPushPass(B.push)

    sync()

    use(A)
    const result = await runPullPass(A.pull)
    expect(result.deletedConversations).toEqual(['conv-1'])
    expect(await getAllConversationRecordKeys()).not.toContain('conv-1')
  })

  it('converges when both devices edit before either syncs', async () => {
    // The concurrent-edit split, across transports. Both write, then both
    // pull, and they must agree on one winner rather than each keeping its
    // own.
    use(A)
    await putConversationRecord(conv('conv-1', 'ct-from-a'))
    await runPushPass(A.push)

    use(B)
    await putConversationRecord(conv('conv-1', 'ct-from-b'))
    await runPushPass(B.push)

    sync()

    use(A)
    await runPullPass(A.pull)
    const onA = (await getConversationRecord('conv-1'))?.encrypted
    use(B)
    await runPullPass(B.pull)
    const onB = (await getConversationRecord('conv-1'))?.encrypted

    expect(onA).toBe(onB)
  })

  it('leaves the bucket holding only sealed bytes', async () => {
    // Same guarantee the folder gets: nothing the pub/priv split leaves in the
    // clear for IndexedDB indexing may reach the storage provider.
    use(A)
    await putConversationRecord(conv('conv-1'))
    await putMessageRecord(msg('msg-1'))
    await runPushPass(A.push)
    sync()

    for (const key of bucket.keys()) {
      const text = new TextDecoder().decode(bucket.get(key)!)
      expect(text).not.toContain('ct-conv-1')
      expect(text).not.toContain('completed-clean')
      expect(text).not.toContain('gpt-x')
    }
    // Guards the loop above against passing vacuously on an empty bucket.
    expect(bucket.keys().length).toBeGreaterThan(0)
  })
})

// This suite already pins that a record is byte-identical on the wire ACROSS
// BACKENDS. The at-rest bytes migration
// needs the same identity ACROSS
// RECORD SHAPES: the envelope is one of the external formats held fixed at
// base64, which is what keeps MIRROR_VERSION at 1 and lets a mixed-version
// fleet converge in both directions.
//
// The failure this guards is silent and total. `stringifyWithBigint` takes
// `unknown`, so a byte-shaped `record.encrypted` type-checks and serialises to
// `{"0":99,"1":116,...}` — a well-formed envelope every peer accepts and no
// peer can ever decrypt.
describe('mirror — byte-shaped records on the wire', () => {
  /** The same ciphertext, in the shape the write flip will store. */
  function asBytes(record: ConversationRecord): ConversationRecord {
    const encrypted = base64.decode(record.encrypted as string)
    // `ArrayBuffer.isView`, not `toBeInstanceOf(Uint8Array)`: under jsdom a
    // TextEncoder-produced array comes from another realm and fails the
    // instanceof check while being a perfectly good Uint8Array.
    // Without this the helper can be neutered to return the string unchanged
    // and the whole byte-shape suite stays green — re-testing the legacy path
    // under a name that claims otherwise.
    expect(ArrayBuffer.isView(encrypted)).toBe(true)
    return { ...record, encrypted }
  }

  it('pushes a byte-shaped record as a valid envelope carrying canonical base64', async () => {
    const ct = base64.encode(new TextEncoder().encode('real-age-ciphertext-bytes'))
    use(A)
    await putConversationRecord(asBytes(conv('conv-1', ct)))
    await runPushPass(A.push)
    sync()

    // The peer reads it back through the ordinary path: the envelope carried
    // the STRING shape (the same base64 a string-era build would have sent),
    // and the peer's ingress normalisation stored it as bytes again.
    use(B)
    const applied = await runPullPass(B.pull)
    expect(applied.conversationsApplied).toEqual(['conv-1'])
    const landed = (await getConversationRecord('conv-1'))!.encrypted
    expect(ArrayBuffer.isView(landed)).toBe(true)
    expect(toCiphertextBase64(landed)).toBe(ct)
  })
})

describe('mirror — one device moving to a different target', () => {
  /**
   * The same device, same credential, pointed at the bucket instead of the
   * folder. Two SEPARATE trees: `sync()` is deliberately never called here, so
   * neither store knows anything about the other — which is the whole point.
   */
  function aOnTheBucket(): Device {
    return makeDevice('cred-a', A.deviceId, B.pull.backend)
  }

  async function deleteLocally(id: string): Promise<void> {
    await enqueueTombstone({
      kind: 'conv',
      id,
      at: new Date(clock).toISOString(),
      stamp: await mintTombstoneStamp(A.deviceId, (clock += 1000)),
      flushed: false,
      attempts: 0,
    })
    await deleteConversationRecord(id)
  }

  it('ingests the new target’s chats instead of deleting them', async () => {
    // The reported failure, end to end: stop syncing, connect somewhere else
    // that holds your chats, and the first pass deletes them again and reports
    // having applied nothing.
    //
    // The cause was that a FLUSHED tombstone survived `resetFolderState()`, on
    // the reasoning that a journalled deletion describes the device rather than
    // the folder. It does not: once flushed it is a file in the tree it was
    // flushed into, and the local row only exists so this device observes its
    // own deletion in a subtree the pull pass skips. Carried into a new tree it
    // suppresses the record unconditionally and forever — `resolveConversation`
    // answers `deleted` before it looks at a single candidate.
    use(B)
    await putConversationRecord(conv('conv-1'))
    await putConversationRecord(conv('conv-2'))
    await runPushPass(B.push)

    use(A)
    await putConversationRecord(conv('conv-1'))
    await putConversationRecord(conv('conv-2'))
    await runPushPass(A.push)
    await deleteLocally('conv-1')
    await deleteLocally('conv-2')
    // Publishes the tombstones into the folder and marks them flushed.
    await runPushPass(A.push)
    await runPullPass(A.pull)
    expect(await getConversationRecord('conv-1')).toBeFalsy()

    // Disconnect, then connect a different target: the engine calls exactly
    // this when the target's manifest id is not the one the ledger describes.
    await resetFolderState()

    const moved = aOnTheBucket()
    const result = await runPullPass(moved.pull)

    expect([...result.deletedConversations]).toEqual([])
    expect(result.conversationsApplied.sort()).toEqual(['conv-1', 'conv-2'])
    expect((await getConversationRecord('conv-1'))?.encrypted).toBe('ct-conv-1')
    expect((await getConversationRecord('conv-2'))?.encrypted).toBe('ct-conv-2')
  })

  it('does not delete out of the new target what it just copied in', async () => {
    // The worse half of the same bug, and the one that actually destroys data
    // rather than merely hiding it. `runPass` pushes and then pulls. The push
    // writes the whole archive into the new target — that is the "it copied
    // everything over" the user sees — and the pull's retirement sweep then
    // walks the push ledger it just populated and DELETES every file whose
    // record is tombstoned, out of the target itself. Copy, then wipe, in one
    // pass, with no error anywhere.
    //
    // A local record coexisting with a tombstone for its own id is not exotic:
    // restoring a backup re-puts conversations under their original ids, and
    // any device that had deleted them still holds the tombstone.
    use(A)
    await putConversationRecord(conv('conv-1'))
    await runPushPass(A.push)
    await deleteLocally('conv-1')
    await runPushPass(A.push)
    await runPullPass(A.pull)

    // Back again — a restore, or a second instance that still has the chat.
    await putConversationRecord(conv('conv-1'))
    await resetFolderState()

    const moved = aOnTheBucket()
    await runPushPass(moved.push)
    expect(bucket.keys().some((key) => key.includes('/conversations/conv-1.age'))).toBe(true)

    await runPullPass(moved.pull)

    expect(bucket.keys().some((key) => key.includes('/conversations/conv-1.age'))).toBe(true)
    expect(await getConversationRecord('conv-1')).toBeTruthy()
  })

  it('lets an undelivered deletion lapse rather than carrying it across', async () => {
    // The accepted cost of the rule above, pinned so nobody "fixes" it back.
    //
    // A chat deleted while nothing was connected has been deleted in no tree,
    // so dropping its row resurrects it when the newly adopted tree still holds
    // it — which merge.ts otherwise forbids outright. Taken deliberately: a
    // carried tombstone destroys data irreversibly, while a resurrected chat
    // can be deleted again. Switching targets is unconditionally safe, and that
    // is the property worth paying for.
    use(B)
    await putConversationRecord(conv('conv-3'))
    await runPushPass(B.push)

    use(A)
    await putConversationRecord(conv('conv-3'))
    await deleteLocally('conv-3')
    await resetFolderState()

    const moved = aOnTheBucket()
    await runPushPass(moved.push)
    await runPullPass(moved.pull)

    expect(await getConversationRecord('conv-3')).toBeTruthy()
    // The deletion is not propagated to a tree it was never about.
    expect(bucket.keys().some((key) => key.includes('/tombstones/'))).toBe(false)
  })
})
