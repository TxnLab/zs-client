// Push: get this device's records into the folder.
//
// Structured as **tee-as-hint, reconciler-as-truth**, because the obvious
// design — tee every write off `runPersistOp` — is silently incomplete.
// `persistForkedConversation` is called straight from the `forkConversation`
// thunk, and restore-from-backup and the account-to-account carry write
// records directly through the idb layer. None of those produce a
// `PersistOp`, so a pure tee would never sync a forked chat and would never
// notice. Worse, it would keep not noticing as new write paths are added by
// people who have never heard of this file.
//
// So the reconciler reads IndexedDB and is authoritative; the tee only marks
// ids dirty to shorten latency. The one thing the reconciler CANNOT do is
// notice a deletion — see the hard rule below.

import { base64 } from '@scure/base'

import {
  forEachConversationRecord,
  forEachMessageRecord,
  getAllConversationRecordKeys,
  getAllMessageRecordKeys,
  getConversationRecord,
  getMessageRecord,
} from '../idb.ts'
import type { ConversationRecord, MessageRecord } from '../schema.ts'
import type { EncryptionCodec } from '../codec.ts'
import { stringifyWithBigint } from './bigint-json.ts'
import {
  allPushStates,
  getHlc,
  getSeq,
  markTombstoneFlushed,
  pendingTombstones,
  putPushState,
  recordTombstoneFailure,
  setHlc,
  setSeq,
  type PushState,
} from './bookkeeping.ts'
import { formatStamp, tick, type HlcState } from './clock.ts'
import { isMirrorErrorKind, type MirrorBackend } from './backend.ts'
import { sealEnvelope } from './envelope.ts'
import { conversationPath, headPath, messagePath, tombstonePath } from './paths.ts'
import {
  MIRROR_FORMAT,
  MIRROR_VERSION,
  type ConversationStamps,
  type MessageStamps,
  type Stamp,
} from './types.ts'

/**
 * Cheap change detector.
 *
 * **This is not a content hash, and must never be treated as one.** AGE
 * ciphertext is randomised per encryption — a fresh file key and a fresh
 * X25519 ephemeral share go into every header — so re-encrypting a record
 * whose fields did not change still produces a completely different string.
 * What this detects is therefore "was re-persisted", not "logically changed".
 *
 * That is the right signal here, because in this codebase a re-persist only
 * happens on a real mutation. But it means the fingerprint can never be used
 * to answer "are these two records equal", and anyone who "optimises" it into
 * a comparison across devices will have introduced a bug that looks correct.
 *
 * It is O(1) per record on purpose: hashing the full ciphertext would mean
 * hashing multi-megabyte base64 image blobs on every pass.
 */
export function cheapFingerprint(record: ConversationRecord | MessageRecord): string {
  const { encrypted, ...pub } = record
  // A string record keeps the format it always had, so a legacy row that
  // nothing rewrote still matches the fingerprint stamped when it was pushed.
  // The byte form is spelled out deliberately: interpolating a Uint8Array
  // slice yields comma-joined decimals, up to ~511 characters per row.
  const prefix =
    typeof encrypted === 'string'
      ? encrypted.slice(0, 128)
      : base64.encode(encrypted.subarray(0, 128))
  // Bigint-safe: `pub` includes `model.operatorId`, a uint64 that a plain
  // `JSON.stringify` throws on. Only messages carrying model attribution have
  // it, so a bare stringify here fails on real archives while passing any
  // fixture that omits the field.
  return `${encrypted.length}:${prefix}:${stringifyWithBigint(pub)}`
}

/**
 * The fingerprint a string-era build stamped for this record's ciphertext —
 * what `cheapFingerprint` returns for the same bytes in their base64 shape.
 * `unchangedSincePush` consults it when the stored fingerprint predates the
 * row's move to bytes, so the first pass after the at-rest flip re-stamps
 * instead of re-sealing and re-uploading the whole archive.
 *
 * Kept indefinitely: a device dormant across the flip needs it whenever it
 * wakes. And kept O(1): this runs for every record whose fingerprint moved,
 * which after the flip is every genuinely changed record, forever — a full
 * encode of a multi-megabyte image ciphertext on each of those is real cost.
 * Base64 maps each 3 bytes to 4 characters, so the first 128 characters of the
 * full encoding are exactly the encoding of the first 96 bytes (and for a
 * shorter blob the whole padded string, which `slice(0, 128)` left intact);
 * the total length is `4 * ceil(n / 3)`. Pinned against the literal old
 * formula in push.test.ts — do not "simplify" to a full encode.
 */
export function legacyFingerprint(record: ConversationRecord | MessageRecord): string {
  const { encrypted, ...pub } = record
  if (typeof encrypted === 'string') return cheapFingerprint(record)
  const length = 4 * Math.ceil(encrypted.length / 3)
  return `${length}:${base64.encode(encrypted.subarray(0, 96))}:${stringifyWithBigint(pub)}`
}

/**
 * Has this record been re-persisted since the ledger last saw it? The
 * dual-compare: a stored fingerprint that matches neither the current form
 * nor the legacy form means a real change. One that matches only the legacy
 * form means the row moved from base64 to bytes underneath an unchanged
 * ledger entry, so the entry is re-stamped in place and nothing is pushed.
 * (The observed alternative was
 * a full-fleet re-push of every record on the first pass after the flip.)
 */
async function unchangedSincePush(
  previous: PushState | undefined,
  record: ConversationRecord | MessageRecord,
): Promise<boolean> {
  if (!previous) return false
  const current = cheapFingerprint(record)
  if (previous.pushedFingerprint === current) return true
  if (typeof record.encrypted === 'string') return false
  if (previous.pushedFingerprint !== legacyFingerprint(record)) return false
  await putPushState({ ...previous, pushedFingerprint: current })
  return true
}

export interface PushContext {
  codec: EncryptionCodec
  backend: MirrorBackend
  deviceId: string
  /** Wall clock, injected so tests can drive a jumping clock. */
  now: () => number
}

export interface PushResult {
  conversationsPushed: number
  messagesPushed: number
  tombstonesFlushed: number
  /** Records skipped this pass because the file was locked by the sync client. */
  deferred: number
}

interface ClockCursor {
  state: HlcState
}

function nextStamp(cursor: ClockCursor, ctx: PushContext): Stamp {
  cursor.state = tick(cursor.state, ctx.now())
  return formatStamp(cursor.state, ctx.deviceId)
}

/**
 * Which registers changed, when the caller knows. The persistence listeners
 * do know — `conversationRenamed` moves only `title`, `conversationPinned`
 * only `pinnedAt` — and passing that through keeps concurrent-edit splits
 * rare, since a device that only renamed does not also claim a newer `body`.
 *
 * Absent, every register is bumped, which is correct but coarser.
 */
export type ChangedRegisters = readonly ('title' | 'pinnedAt' | 'systemPrompt' | 'body')[]

function bumpConversationStamps(
  previous: ConversationStamps | undefined,
  changed: ChangedRegisters | undefined,
  cursor: ClockCursor,
  ctx: PushContext,
): ConversationStamps {
  const fresh = nextStamp(cursor, ctx)
  if (!previous) {
    return { title: fresh, pinnedAt: fresh, systemPrompt: fresh, body: fresh }
  }
  if (!changed) {
    return { title: fresh, pinnedAt: fresh, systemPrompt: fresh, body: fresh }
  }
  const next: ConversationStamps = { ...previous }
  for (const register of changed) next[register] = fresh
  return next
}

async function pushConversation(
  ctx: PushContext,
  cursor: ClockCursor,
  record: ConversationRecord,
  previous: PushState | undefined,
  changed?: ChangedRegisters,
): Promise<void> {
  const stamps = bumpConversationStamps(
    previous?.stamps as ConversationStamps | undefined,
    changed,
    cursor,
    ctx,
  )
  const sealed = await sealEnvelope(ctx.codec, {
    f: MIRROR_FORMAT,
    v: MIRROR_VERSION,
    kind: 'conv',
    deviceId: ctx.deviceId,
    stamps,
    record,
  })
  await ctx.backend.writeBinaryFile(conversationPath(ctx.deviceId, record.id), sealed)
  await putPushState({
    recordId: record.id,
    kind: 'conv',
    stamps,
    pushedFingerprint: cheapFingerprint(record),
    appliedStamps: previous?.appliedStamps,
  })
}

async function pushMessage(
  ctx: PushContext,
  cursor: ClockCursor,
  record: MessageRecord,
  previous: PushState | undefined,
): Promise<void> {
  const stamps: MessageStamps = { body: nextStamp(cursor, ctx) }
  const sealed = await sealEnvelope(ctx.codec, {
    f: MIRROR_FORMAT,
    v: MIRROR_VERSION,
    kind: 'msg',
    deviceId: ctx.deviceId,
    stamps,
    record,
  })
  await ctx.backend.writeBinaryFile(messagePath(ctx.deviceId, record.id), sealed)
  await putPushState({
    recordId: record.id,
    kind: 'msg',
    conversationId: record.conversationId,
    stamps,
    pushedFingerprint: cheapFingerprint(record),
    appliedStamps: previous?.appliedStamps,
  })
}

/**
 * Flush journalled deletions.
 *
 * Tombstones come only from here, never from the reconciler, so a flush that
 * fails must stay queued rather than being dropped — the deletion has already
 * been applied locally and this file is the only thing that will carry it to
 * the user's other machines.
 */
async function flushTombstones(ctx: PushContext): Promise<number> {
  let flushed = 0
  for (const tomb of await pendingTombstones()) {
    if (tomb.seq === undefined) continue
    try {
      const sealed = await sealEnvelope(ctx.codec, {
        f: MIRROR_FORMAT,
        v: MIRROR_VERSION,
        kind: 'tomb',
        deviceId: ctx.deviceId,
        stamp: tomb.stamp,
        target: {
          kind: tomb.kind,
          id: tomb.id,
          conversationId: tomb.conversationId,
          at: tomb.at,
        },
      })
      await ctx.backend.writeBinaryFile(tombstonePath(ctx.deviceId, tomb.id), sealed)
      await markTombstoneFlushed(tomb.seq)
      flushed++
    } catch (err) {
      await recordTombstoneFailure(tomb.seq, err instanceof Error ? err.name : String(err))
    }
  }
  return flushed
}

async function writeHead(ctx: PushContext): Promise<void> {
  const seq = (await getSeq()) + 1
  const sealed = await sealEnvelope(ctx.codec, {
    f: MIRROR_FORMAT,
    v: MIRROR_VERSION,
    kind: 'head',
    deviceId: ctx.deviceId,
    seq,
  })
  await ctx.backend.writeBinaryFile(headPath(ctx.deviceId), sealed)
  await setSeq(seq)
}

export interface PushOptions {
  /**
   * Ids the tee marked dirty. When present only these are considered, which
   * is the fast path after an ordinary write. When absent every record is
   * examined — the connect / unlock / periodic sweep.
   */
  dirty?: { conversations: Set<string>; messages: Set<string> }
  /** Per-conversation register hints from the persistence listeners. */
  changed?: Map<string, ChangedRegisters>
  /**
   * Also re-read every record and compare fingerprints (tier 3). Catches an
   * in-place mutation made by a write path nobody told us about. Off by
   * default because it streams the whole archive.
   */
  deepVerify?: boolean
}

/**
 * One push pass.
 *
 * ## The rule that must never be relaxed
 *
 * **This function never deletes anything and never writes a tombstone.** It
 * is additive: it publishes records that are new or changed, and that is all.
 *
 * The tempting "optimisation" is to notice that bookkeeping lists a record
 * IndexedDB no longer has, and conclude the user deleted it. That is wrong,
 * and it is wrong in the worst possible direction. IndexedDB disappears for
 * reasons that have nothing to do with intent: storage eviction under
 * pressure, "clear site data", a private window closing, a profile switch
 * landing on an empty database, or `openDb()` rejecting because the
 * active-credential effect has not run yet. Under absence-implies-deletion,
 * any one of those on any one machine would tombstone the entire archive and
 * propagate a full history wipe to every other device. The folder is supposed
 * to be the durability story; that rule would make it the thing that destroys
 * the data.
 *
 * It is also flatly wrong about this codebase: `sessionCleared` deliberately
 * leaves ciphertext in IndexedDB for warm restart, so "gone from the slice"
 * and even "gone from the store" genuinely do not mean deleted.
 *
 * Deletions arrive only via `enqueueTombstone`, journalled by the tee at the
 * moment the user asks for one. Pinned by
 * "a reconcile over an EMPTY IndexedDB writes no tombstones and deletes nothing".
 */
export async function runPushPass(
  ctx: PushContext,
  options: PushOptions = {},
): Promise<PushResult> {
  const result: PushResult = {
    conversationsPushed: 0,
    messagesPushed: 0,
    tombstonesFlushed: 0,
    deferred: 0,
  }
  const cursor: ClockCursor = { state: await getHlc() }

  // Deletions first: they were journalled before the local delete, so the
  // user has already seen the chat disappear here. Carrying that to their
  // other machines matters more than publishing an edit.
  result.tombstonesFlushed = await flushTombstones(ctx)

  const ledger = new Map((await allPushStates()).map((s) => [s.recordId, s]))

  const convIds = options.dirty
    ? [...options.dirty.conversations]
    : await getAllConversationRecordKeys()
  const msgIds = options.dirty ? [...options.dirty.messages] : await getAllMessageRecordKeys()

  // Tier 2, the cheap diff: an id present in IndexedDB but absent from the
  // ledger is new from SOME write path. This is what catches a forked
  // conversation, a restored backup, an account carry, and anything added
  // later — without those paths having to know the mirror exists.
  for (const id of convIds) {
    const previous = ledger.get(id)
    const record = await getConversationRecord(id)
    if (!record) continue // Vanished mid-pass. NOT a deletion — see above.
    if (await unchangedSincePush(previous, record)) continue
    try {
      await pushConversation(ctx, cursor, record, previous, options.changed?.get(id))
      result.conversationsPushed++
    } catch (err) {
      // A file the sync client is briefly holding open is transient; leave it
      // for the next pass rather than pausing the mirror over it.
      if (!isMirrorErrorKind(err, 'locked')) throw err
      result.deferred++
    }
  }

  for (const id of msgIds) {
    const previous = ledger.get(id)
    const record = await getMessageRecord(id)
    if (!record) continue
    if (await unchangedSincePush(previous, record)) continue
    try {
      await pushMessage(ctx, cursor, record, previous)
      result.messagesPushed++
    } catch (err) {
      if (!isMirrorErrorKind(err, 'locked')) throw err
      result.deferred++
    }
  }

  if (options.deepVerify) {
    // The cursor visitors are synchronous, so candidates are collected on the
    // cheap comparison and the dual-compare (which may write the ledger) runs
    // once the cursors are closed.
    const staleConvs: ConversationRecord[] = []
    const staleMsgs: MessageRecord[] = []
    await forEachConversationRecord((rec) => {
      const previous = ledger.get(rec.id)
      if (previous && previous.pushedFingerprint !== cheapFingerprint(rec)) staleConvs.push(rec)
    })
    await forEachMessageRecord((rec) => {
      const previous = ledger.get(rec.id)
      if (previous && previous.pushedFingerprint !== cheapFingerprint(rec)) staleMsgs.push(rec)
    })
    for (const rec of staleConvs) {
      if (await unchangedSincePush(ledger.get(rec.id), rec)) continue
      await pushConversation(ctx, cursor, rec, ledger.get(rec.id))
      result.conversationsPushed++
    }
    for (const rec of staleMsgs) {
      if (await unchangedSincePush(ledger.get(rec.id), rec)) continue
      await pushMessage(ctx, cursor, rec, ledger.get(rec.id))
      result.messagesPushed++
    }
  }

  await setHlc(cursor.state)

  // Only advertise a new seq when something actually landed, so peers do not
  // burn a full subtree enumeration on a no-op pass.
  if (result.conversationsPushed + result.messagesPushed + result.tombstonesFlushed > 0) {
    await writeHead(ctx)
  }
  return result
}

/** Stamp for a tombstone, minted and persisted at journal time. */
export async function mintTombstoneStamp(deviceId: string, now: number): Promise<Stamp> {
  const state = tick(await getHlc(), now)
  await setHlc(state)
  return formatStamp(state, deviceId)
}
