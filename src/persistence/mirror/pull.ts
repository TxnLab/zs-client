// Pull: bring other devices' records in.
//
// Three stages — scan, merge, apply — plus garbage collection of our own
// superseded copies. The symmetric half of push.ts's hard rule applies here:
// **a record present locally but absent from the folder is not a deletion.**
// Only an explicit tombstone removes anything, in either direction. A peer
// that has not finished syncing, a folder that is still replicating, a
// subtree we could not read — all of them look like absence, and none of them
// is intent.

import {
  deleteConversationRecord,
  deleteMessageRecord,
  getConversationRecord,
  putConversationRecord,
  putMessageRecord,
} from '../idb.ts'
import { decryptConversation, encryptConversation } from '../index.ts'
import { normalizeCiphertextForStorage, type EncryptionCodec } from '../codec.ts'
import type { ConversationRecord, MessageRecord } from '../schema.ts'
import {
  allPushStates,
  allTombstones,
  deleteFolderIndexEntry,
  deletePushState,
  getPushState,
  getFolderIndex,
  getHlc,
  putFolderIndexEntry,
  putPushState,
  setHlc,
  type FolderIndexEntry,
  type PushState,
} from './bookkeeping.ts'
import { formatStamp, observeAll, tick } from './clock.ts'
import { openEnvelope } from './envelope.ts'
import type { MirrorBackend } from './backend.ts'
import {
  bucketFor,
  conversationPath,
  DEVICES_DIR,
  HEAD_NAME,
  MESSAGES_DIR,
  MIRROR_ROOT,
  messagePath,
  parseRelPath,
  relPathKey,
} from './paths.ts'
import { sealEnvelope } from './envelope.ts'
import {
  isGcEligible,
  mergedStamps,
  resolveConversation,
  resolveMessage,
  suppressedConversationIds,
  type ConversationCandidate,
  type MessageCandidate,
  type TombstoneCandidate,
} from './merge.ts'
import { cheapFingerprint } from './push.ts'
import {
  CONVERSATION_REGISTERS,
  MESSAGE_REGISTERS,
  MIRROR_FORMAT,
  MIRROR_VERSION,
  MirrorVersionError,
  type ConversationStamps,
  type MessageStamps,
} from './types.ts'

export interface PullContext {
  /** `dek.mirror` — opens the envelopes. */
  codec: EncryptionCodec
  /**
   * `dek.content` — opens the records themselves. Used ONLY on the split
   * merge path; every other path moves the inner blob verbatim.
   */
  contentCodec: EncryptionCodec
  backend: MirrorBackend
  deviceId: string
  now: () => number
}

export interface PullOptions {
  /**
   * Allow skipping a peer whose advertised `seq` has not moved.
   *
   * Only safe on a timer tick. Cloud clients replicate files in arbitrary
   * order, so a bumped `seq` can arrive before the records it advertises —
   * and a *stale* `seq` can accompany files that did land. Focus,
   * visibilitychange and manual refresh therefore always enumerate in full,
   * which is what guarantees eventual convergence regardless of replication
   * order.
   */
  useHeadSeqSkip?: boolean
  /**
   * Conversations with a live stream (or an in-flight compaction) on this
   * device. Never ingested into — a remote record landing under a running
   * stream is the ugliest race available, so those are deferred wholesale.
   */
  busyConversationIds?: Set<string>
}

export interface PullResult {
  reachable: boolean
  filesScanned: number
  filesRead: number
  unreadable: number
  unknownVersion: number
  conversationsApplied: string[]
  messagesApplied: number
  deletedConversations: string[]
  deletedMessages: string[]
  skippedBusy: string[]
  collected: number
  conflictCopiesSwept: number
}

function emptyResult(): PullResult {
  return {
    reachable: true,
    filesScanned: 0,
    filesRead: 0,
    unreadable: 0,
    unknownVersion: 0,
    conversationsApplied: [],
    messagesApplied: 0,
    deletedConversations: [],
    deletedMessages: [],
    skippedBusy: [],
    collected: 0,
    conflictCopiesSwept: 0,
  }
}

// ─── Scan ───────────────────────────────────────────────────────────

async function scanPeers(
  ctx: PullContext,
  options: PullOptions,
  result: PullResult,
): Promise<Map<string, FolderIndexEntry>> {
  const cached = new Map((await getFolderIndex()).map((e) => [e.path, e]))
  const fresh = new Map<string, FolderIndexEntry>()

  const deviceIds = await ctx.backend.listSubdirectories([MIRROR_ROOT, DEVICES_DIR])
  for (const peerId of deviceIds) {
    // Our own subtree is never scanned: we know what we wrote, and reading it
    // back would just be re-reading our own archive on every pass.
    if (peerId === ctx.deviceId) continue

    const headPathSegments = [MIRROR_ROOT, DEVICES_DIR, peerId, HEAD_NAME]
    const headKey = relPathKey(headPathSegments)
    let advertisedSeq: number | undefined
    try {
      const headBytes = await ctx.backend.readBinaryFile(headPathSegments)
      if (headBytes) {
        const env = await openEnvelope(ctx.codec, headBytes, {
          deviceId: peerId,
          kind: 'head',
          recordId: '#head',
        })
        if (env.kind === 'head') advertisedSeq = env.seq
      }
    } catch {
      // An unreadable head is not a reason to skip a peer's records — it is a
      // reason to stop trusting the shortcut and enumerate them.
      advertisedSeq = undefined
    }

    const cachedHead = cached.get(headKey)
    const unchanged =
      advertisedSeq !== undefined && cachedHead?.seq === advertisedSeq && cachedHead.state === 'ok'
    if (options.useHeadSeqSkip && unchanged) {
      // Carry this peer's cached entries forward untouched.
      for (const [path, entry] of cached) {
        if (entry.deviceId === peerId) fresh.set(path, entry)
      }
      continue
    }

    const files = await ctx.backend.walkFiles([MIRROR_ROOT, DEVICES_DIR, peerId])
    result.filesScanned += files.length
    for (const file of files) {
      const path = relPathKey(file.segments)
      const parsed = parseRelPath(file.segments)
      if (!parsed) continue
      // The head is read explicitly above, by name. Letting the walk pick it
      // up as well would re-read it on every pass, since the entry we cache
      // for it is keyed by seq rather than by its revision.
      if (parsed.kind === 'head') continue

      const previous = cached.get(path)
      // An unmoved revision means the bytes are the bytes we already parsed.
      // This is what keeps a poll from reopening an archive whose message
      // blobs can each be tens of megabytes.
      if (previous && previous.revision === file.revision) {
        fresh.set(path, previous)
        continue
      }

      const entry = await readEntry(ctx, file.segments, parsed, file.revision)
      result.filesRead++
      if (entry.state === 'unreadable') result.unreadable++
      if (entry.state === 'unknown') result.unknownVersion++
      fresh.set(path, entry)
    }

    if (advertisedSeq !== undefined) {
      fresh.set(headKey, {
        path: headKey,
        deviceId: peerId,
        kind: 'head',
        recordId: '#head',
        revision: '',
        state: 'ok',
        seq: advertisedSeq,
      })
    }
  }

  // Persist the new index, dropping entries for files that are gone. Dropping
  // an index row is bookkeeping only — it never implies the record was
  // deleted, and never touches IndexedDB.
  for (const path of cached.keys()) {
    if (!fresh.has(path)) await deleteFolderIndexEntry(path)
  }
  for (const entry of fresh.values()) await putFolderIndexEntry(entry)
  return fresh
}

async function readEntry(
  ctx: PullContext,
  segments: string[],
  parsed: NonNullable<ReturnType<typeof parseRelPath>>,
  revision: string,
): Promise<FolderIndexEntry> {
  const path = relPathKey(segments)
  const base: FolderIndexEntry = {
    path,
    deviceId: parsed.deviceId,
    kind: parsed.kind,
    recordId: parsed.kind === 'head' ? '#head' : parsed.recordId,
    revision,
    state: 'unreadable',
    conflict: parsed.kind === 'head' ? false : parsed.conflict,
  }
  try {
    const bytes = await ctx.backend.readBinaryFile(segments)
    if (bytes === null) return base
    const env = await openEnvelope(ctx.codec, bytes, {
      deviceId: parsed.deviceId,
      kind: parsed.kind,
      recordId: base.recordId,
    })
    if (env.kind === 'conv') {
      return { ...base, state: 'ok', stamps: env.stamps }
    }
    if (env.kind === 'msg') {
      return {
        ...base,
        state: 'ok',
        stamps: env.stamps,
        conversationId: env.record.conversationId,
      }
    }
    if (env.kind === 'tomb') {
      return {
        ...base,
        state: 'ok',
        stamps: { body: env.stamp },
        tombstone: env.target,
      }
    }
    return { ...base, state: 'ok', seq: env.seq }
  } catch (err) {
    // A version we do not understand is left strictly alone — never applied,
    // never collected — so an older client cannot destroy what a newer one
    // wrote.
    if (err instanceof MirrorVersionError) return { ...base, state: 'unknown' }
    // Everything else (a failed seal, a torn half-replicated file, another
    // profile's record) is cached as unreadable against this revision, so it
    // is not retried until the bytes change — which is also how a
    // partially-synced file heals itself.
    return base
  }
}

// ─── Candidate assembly ─────────────────────────────────────────────

/**
 * Marks a record whose deletion we have already applied. Kept in the ledger
 * so a tombstone that stays in the folder forever (which is what makes
 * "delete always wins" hold) does not mean re-applying the delete, and
 * re-opening the files around it, on every single pass.
 */
const DELETED_SENTINEL = 'deleted'

const DELETED_STAMPS = { title: '', pinnedAt: '', systemPrompt: '', body: '' }

/**
 * Is there nothing left to do for this record?
 *
 * Answered from stamps only — the folder index carries them, so this costs no
 * file reads. Returns true when the merged stamps are exactly what we last
 * applied, or when a deletion we already carried out is still tombstoned.
 */
function isAlreadySettled(
  state: PushState | undefined,
  entries: readonly FolderIndexEntry[],
  tombs: readonly TombstoneCandidate[],
  registers: readonly string[],
): boolean {
  if (!state) return false
  if (tombs.length > 0) return state.pushedFingerprint === DELETED_SENTINEL
  const applied = state.appliedStamps as Record<string, string> | undefined
  if (!applied) return false
  const stampSets = [
    ...entries.map((e) => (e.stamps ?? {}) as Record<string, string>),
    state.stamps as Record<string, string>,
  ]
  const merged = mergedStamps(stampSets, registers)
  return registers.every((r) => applied[r] === merged[r])
}

/**
 * Tombstones from every peer, keyed by the id they delete.
 *
 * Record candidates are assembled lazily instead: the index already carries
 * each file's stamps, which is everything the merge needs to pick a winner,
 * so only the file that actually wins is ever re-opened.
 */
function collectTombstones(
  index: Map<string, FolderIndexEntry>,
): Map<string, TombstoneCandidate[]> {
  const tombstones = new Map<string, TombstoneCandidate[]>()
  for (const entry of index.values()) {
    if (entry.state !== 'ok' || entry.kind !== 'tomb' || !entry.tombstone) continue
    const list = tombstones.get(entry.tombstone.id) ?? []
    list.push({
      deviceId: entry.deviceId,
      stamp: entry.stamps?.body ?? '',
      target: entry.tombstone,
    })
    tombstones.set(entry.tombstone.id, list)
  }
  return tombstones
}

// ─── Apply ──────────────────────────────────────────────────────────

/**
 * Union two copies of one conversation, field by field, according to which
 * device won each register. The only place the mirror handles cleartext.
 */
async function mergeSplitConversation(
  ctx: PullContext,
  winners: Record<(typeof CONVERSATION_REGISTERS)[number], ConversationCandidate>,
): Promise<ConversationRecord> {
  const decrypted = new Map<
    ConversationCandidate,
    Awaited<ReturnType<typeof decryptConversation>>
  >()
  for (const candidate of new Set(Object.values(winners))) {
    decrypted.set(candidate, await decryptConversation(ctx.contentCodec, candidate.record))
  }
  const body = decrypted.get(winners.body)!
  const merged = {
    ...body,
    title: decrypted.get(winners.title)!.title,
    pinnedAt: decrypted.get(winners.pinnedAt)!.pinnedAt,
    systemPrompt: decrypted.get(winners.systemPrompt)!.systemPrompt,
    // `createdAt` is write-once; take the earliest anyone reports, defensively.
    createdAt: [...decrypted.values()].reduce(
      (min, c) => (c.createdAt < min ? c.createdAt : min),
      body.createdAt,
    ),
    // Not a merge key, but the sidebar sorts on it, so keep the latest.
    updatedAt: [...decrypted.values()].reduce(
      (max, c) => (c.updatedAt > max ? c.updatedAt : max),
      body.updatedAt,
    ),
  }
  return encryptConversation(ctx.contentCodec, merged)
}

export interface ApplyDeps {
  /** Reads a peer's record file on demand — only for a record that won. */
  readRecord: (entry: FolderIndexEntry) => Promise<ConversationRecord | MessageRecord | null>
}

/** Re-open one indexed file to obtain the record it carries. */
async function readRecordFor(
  ctx: PullContext,
  entry: FolderIndexEntry,
): Promise<ConversationRecord | MessageRecord | null> {
  const segments = entry.path.split('/')
  try {
    const bytes = await ctx.backend.readBinaryFile(segments)
    if (bytes === null) return null
    const env = await openEnvelope(ctx.codec, bytes, {
      deviceId: entry.deviceId,
      kind: entry.kind,
      recordId: entry.recordId,
    })
    if (env.kind === 'conv' || env.kind === 'msg') return env.record
    return null
  } catch {
    // Every failure means the same thing here: no candidate from this entry.
    // A file that vanished between the scan and this read, one whose seal will
    // not open, one a peer is still replicating — the merge proceeds without
    // it and the next pass reconsiders. Deliberately NOT distinguished by kind:
    // the previous shape tested for `not-found` and then returned null anyway,
    // which read as a decision while being a no-op.
    return null
  }
}

export async function runPullPass(
  ctx: PullContext,
  options: PullOptions = {},
): Promise<PullResult> {
  const result = emptyResult()

  // An unreachable folder must be distinguishable from an empty one, or the
  // mirror would report "up to date" while syncing against a folder that is
  // not there — and a lapsed permission would hide behind a cheerful status.
  if (!(await ctx.backend.isReachable())) {
    result.reachable = false
    return result
  }

  const index = await scanPeers(ctx, options, result)
  const ledger = await allPushStates()
  const ledgerById = new Map(ledger.map((s) => [s.recordId, s]))

  // Fold every observed stamp into our clock so the next local write is
  // ordered above everything we have seen — otherwise a device with a slow
  // clock could never publish over its peers.
  const observed: string[] = []
  for (const entry of index.values()) {
    if (entry.stamps) observed.push(...Object.values(entry.stamps))
  }
  await setHlc(observeAll(await getHlc(), observed))

  const tombstones = collectTombstones(index)
  // Fold in our OWN journalled deletions. The scan skips our own subtree, so
  // without this the device that performed a delete never observes its own
  // tombstone — and therefore never retires the files it just deleted, which
  // would leave the ciphertext of a chat the user asked to be gone sitting in
  // their sync provider (and its version history) indefinitely.
  for (const own of await allTombstones()) {
    const list = tombstones.get(own.id) ?? []
    if (!list.some((t) => t.deviceId === ctx.deviceId)) {
      list.push({
        deviceId: ctx.deviceId,
        stamp: own.stamp,
        target: {
          kind: own.kind,
          id: own.id,
          conversationId: own.conversationId,
          at: own.at,
        },
      })
    }
    tombstones.set(own.id, list)
  }
  const suppressed = suppressedConversationIds([...tombstones.values()].flat())

  // Before any of the per-record work, and independently of it: get the bytes
  // of deleted chats out of the folder. Deliberately not folded into the
  // deleted branch below, which is skipped once a deletion is settled — the
  // files must be retired even for chats deleted long ago.
  await retireTombstonedOwnFiles(ctx, tombstones, ledger, result)
  const busy = options.busyConversationIds ?? new Set<string>()

  // Group peer record entries by id.
  const convEntries = new Map<string, FolderIndexEntry[]>()
  const msgEntries = new Map<string, FolderIndexEntry[]>()
  for (const entry of index.values()) {
    if (entry.state !== 'ok') continue
    if (entry.kind === 'conv') {
      convEntries.set(entry.recordId, [...(convEntries.get(entry.recordId) ?? []), entry])
    } else if (entry.kind === 'msg') {
      msgEntries.set(entry.recordId, [...(msgEntries.get(entry.recordId) ?? []), entry])
    }
  }

  // ── Conversations ────────────────────────────────────────────────
  const convIds = new Set([...convEntries.keys(), ...tombstones.keys()])
  for (const id of convIds) {
    const tombs = tombstones.get(id)?.filter((t) => t.target.kind === 'conv') ?? []
    const entries = convEntries.get(id) ?? []
    if (tombs.length === 0 && entries.length === 0) continue

    if (busy.has(id)) {
      result.skippedBusy.push(id)
      continue
    }

    const ledgerStateEarly = ledgerById.get(id)
    // Decide from the indexed stamps alone before opening anything. Without
    // this the apply phase would re-read every peer record on every poll —
    // precisely the cost the scan cache exists to avoid.
    if (isAlreadySettled(ledgerStateEarly, entries, tombs, CONVERSATION_REGISTERS)) continue

    const peerCandidates: ConversationCandidate[] = []
    for (const entry of entries) {
      const record = await readRecordFor(ctx, entry)
      if (!record || !('updatedAt' in record)) continue
      peerCandidates.push({
        deviceId: entry.deviceId,
        stamps: entry.stamps as ConversationStamps,
        record: record as ConversationRecord,
      })
    }

    const ledgerState = ledgerById.get(id)
    const own = await ownConversationCandidate(ctx, ledgerState)
    const all = own ? [...peerCandidates, own] : peerCandidates
    const resolution = resolveConversation(all, tombs)
    if (!resolution) continue

    if (resolution.outcome === 'deleted') {
      // Deleting the conversation cascades to its messages in one
      // transaction, which is why one tombstone suffices for a whole chat.
      await deleteConversationRecord(id)
      // Files were already handled by the retirement sweep at the top of this
      // pass. Read the row back rather than reusing the pre-sweep snapshot,
      // so recording the deletion as settled does not clobber the sweep's
      // `filesRetired` — which would make it re-probe the same path on every
      // pull forever.
      const existing = await getPushState(id)
      await putPushState({
        recordId: id,
        kind: 'conv',
        stamps: DELETED_STAMPS,
        pushedFingerprint: DELETED_SENTINEL,
        appliedStamps: DELETED_STAMPS,
        filesRetired: existing?.filesRetired,
      })
      result.deletedConversations.push(id)
      continue
    }

    // A peer's record arrives base64-shaped from the envelope; the store is
    // bytes. Normalised BEFORE the fingerprint below is taken, so push sees the
    // row it will actually read back and does not re-publish it.
    const record = normalizeCiphertextForStorage(
      resolution.outcome === 'dominating'
        ? resolution.winner.record
        : await mergeSplitConversation(ctx, resolution.winners),
    )

    // Idempotence: skip when the winning stamps are already what we applied.
    const appliedBefore = ledgerState?.appliedStamps as ConversationStamps | undefined
    const alreadyApplied =
      appliedBefore &&
      CONVERSATION_REGISTERS.every((r) => appliedBefore[r] === resolution.stamps[r])
    const weAreTheWinner = resolution.outcome === 'dominating' && resolution.winner === own
    if (alreadyApplied || weAreTheWinner) continue

    await putConversationRecord(record)
    await putPushState({
      recordId: id,
      kind: 'conv',
      // We are now in sync at the merged stamps. Recording them as ours means
      // a later local edit bumps from here (strictly above every peer), and
      // means push does not consider the record changed and re-publish it.
      stamps: resolution.stamps,
      pushedFingerprint: cheapFingerprint(record),
      appliedStamps: resolution.stamps,
    })
    result.conversationsApplied.push(id)

    if (resolution.outcome === 'split') {
      // Republish the union so both parents become collectable and the split
      // collapses instead of recurring on every pass.
      const sealed = await sealEnvelope(ctx.codec, {
        f: MIRROR_FORMAT,
        v: MIRROR_VERSION,
        kind: 'conv',
        deviceId: ctx.deviceId,
        stamps: resolution.stamps,
        record,
      })
      await ctx.backend.writeBinaryFile(conversationPath(ctx.deviceId, id), sealed)
    } else if (own) {
      // A peer dominates our copy on every register, so ours is redundant.
      await collectOwnCopy(ctx, conversationPath(ctx.deviceId, id), result)
    }
  }

  // ── Messages ─────────────────────────────────────────────────────
  const msgIds = new Set([...msgEntries.keys(), ...tombstones.keys()])
  for (const id of msgIds) {
    const tombs = tombstones.get(id)?.filter((t) => t.target.kind === 'msg') ?? []
    const entries = msgEntries.get(id) ?? []
    if (tombs.length === 0 && entries.length === 0) continue

    const ledgerStateEarly = ledgerById.get(id)
    if (isAlreadySettled(ledgerStateEarly, entries, tombs, MESSAGE_REGISTERS)) continue

    const conversationId = tombs[0]?.target.conversationId

    const peerCandidates: MessageCandidate[] = []
    for (const entry of entries) {
      const record = await readRecordFor(ctx, entry)
      if (!record || !('conversationId' in record)) continue
      peerCandidates.push({
        deviceId: entry.deviceId,
        stamps: entry.stamps as MessageStamps,
        record: record as MessageRecord,
      })
    }

    const owningConversation = peerCandidates[0]?.record.conversationId ?? conversationId
    if (
      owningConversation &&
      (busy.has(owningConversation) || suppressed.has(owningConversation))
    ) {
      if (busy.has(owningConversation)) result.skippedBusy.push(owningConversation)
      continue
    }

    const resolution = resolveMessage(peerCandidates, tombs)
    if (!resolution) continue

    if (resolution.outcome === 'deleted') {
      await deleteMessageRecord(id)
      // Same gate as the conversation branch: settle only once the file has
      // actually gone, so a transiently locked file is retried rather than
      // skipped forever.
      if (await collectOwnCopy(ctx, messagePath(ctx.deviceId, id), result)) {
        await putPushState({
          recordId: id,
          kind: 'msg',
          stamps: { body: '' },
          pushedFingerprint: DELETED_SENTINEL,
          appliedStamps: { body: '' },
        })
      }
      result.deletedMessages.push(id)
      continue
    }

    const ledgerState = ledgerById.get(id)
    const appliedBefore = ledgerState?.appliedStamps as MessageStamps | undefined
    const alreadyApplied =
      appliedBefore && MESSAGE_REGISTERS.every((r) => appliedBefore[r] === resolution.stamps[r])
    if (alreadyApplied) continue

    const winner = normalizeCiphertextForStorage(resolution.winner.record)
    await putMessageRecord(winner)
    await putPushState({
      recordId: id,
      kind: 'msg',
      conversationId: winner.conversationId,
      stamps: resolution.stamps,
      pushedFingerprint: cheapFingerprint(winner),
      appliedStamps: resolution.stamps,
    })
    result.messagesApplied++

    if (ledgerState) {
      const ownCandidate: MessageCandidate = {
        deviceId: ctx.deviceId,
        stamps: ledgerState.stamps as MessageStamps,
        record: resolution.winner.record,
      }
      if (isGcEligible(ownCandidate, [...peerCandidates, ownCandidate], MESSAGE_REGISTERS)) {
        await collectOwnCopy(ctx, messagePath(ctx.deviceId, id), result)
      }
    }
  }

  await sweepOwnConflictCopies(ctx, result)
  return result
}

async function ownConversationCandidate(
  ctx: PullContext,
  state: PushState | undefined,
): Promise<ConversationCandidate | null> {
  if (!state || state.kind !== 'conv') return null
  const record = await getConversationRecord(state.recordId)
  if (!record) return null
  return { deviceId: ctx.deviceId, stamps: state.stamps as ConversationStamps, record }
}

/**
 * Retire one of OUR OWN files. Never touches another device's subtree — that
 * is what keeps one-writer-per-file true, and it is also why a peer's
 * conflict-copy litter is left alone rather than tidied.
 */
async function collectOwnCopy(
  ctx: PullContext,
  segments: string[],
  result: PullResult,
): Promise<boolean> {
  try {
    await ctx.backend.removeFile(segments)
    result.collected++
    return true
  } catch {
    // A file we could not remove is retried on the next pass; failing to
    // collect costs disk, not correctness.
    return false
  }
}

/**
 * Retire every file WE published for anything that is now tombstoned.
 *
 * Runs on every pull, over the whole tombstone set, and is deliberately NOT
 * gated on whether the deletion has already been "settled" in IndexedDB.
 * Those are different questions: settling is about local state converging,
 * while this is about bytes still sitting in the user's sync provider. Tying
 * the two together stranded every chat deleted before file retirement
 * existed — the deletion was marked settled, so nothing ever looked at its
 * files again.
 *
 * The message half matters most and is the easiest to miss. One tombstone
 * covers a whole chat — that is what makes a delete cost one file rather than
 * one per turn — so nothing else will ever come along to retire the message
 * files, and those are the bulk of a deleted chat by size (a pasted image
 * rides inline at up to 20 MB).
 *
 * Which files are ours is answered by the push ledger rather than by reading
 * the folder: a message file cannot be mapped back to its conversation
 * without opening it, and the ledger already records exactly what we wrote.
 *
 * Self-limiting: it drops the rows it acts on (and flags the ones it must
 * keep), so once a deleted chat's files are gone later sweeps do no IO.
 *
 * Only ever touches our own subtree — a peer retires its own copies when it
 * sees the same tombstone.
 */
async function retireTombstonedOwnFiles(
  ctx: PullContext,
  tombstones: Map<string, TombstoneCandidate[]>,
  ledger: readonly PushState[],
  result: PullResult,
): Promise<void> {
  const deadConversations = new Set<string>()
  const deadMessages = new Set<string>()
  for (const list of tombstones.values()) {
    for (const t of list) {
      if (t.target.kind === 'conv') deadConversations.add(t.target.id)
      else deadMessages.add(t.target.id)
    }
  }
  if (deadConversations.size === 0 && deadMessages.size === 0) return

  const emptiedBuckets = new Set<string>()
  for (const state of ledger) {
    if (state.kind === 'conv') {
      if (!deadConversations.has(state.recordId) || state.filesRetired) continue
      // The ledger row stays — it carries the settled marker that stops the
      // delete being re-applied on every pass — so the fact that its file is
      // gone is recorded separately, or this sweep would re-probe the same
      // path on every pull for the rest of the profile's life.
      if (await collectOwnCopy(ctx, conversationPath(ctx.deviceId, state.recordId), result)) {
        await putPushState({ ...state, filesRetired: true })
      }
      continue
    }
    // A message dies with its own tombstone, or with its conversation's — one
    // tombstone covers a whole chat, so nothing else will ever retire these.
    const byConversation =
      state.conversationId != null && deadConversations.has(state.conversationId)
    if (!deadMessages.has(state.recordId) && !byConversation) continue
    if (await collectOwnCopy(ctx, messagePath(ctx.deviceId, state.recordId), result)) {
      // Drop the row rather than leaving a marker per message: the record is
      // gone from IndexedDB too, so push has nothing to re-publish, and a
      // deleted chat must not cost the ledger one row per turn forever.
      await deletePushState(state.recordId)
      emptiedBuckets.add(bucketFor(state.recordId))
    }
  }

  // Fanout buckets that just lost their last file would otherwise linger as
  // empty `messages/xx/` directories — which, in a folder the user opens in
  // Finder, reads as the delete not having worked.
  for (const bucket of emptiedBuckets) {
    await ctx.backend.removeDirIfEmpty([
      MIRROR_ROOT,
      DEVICES_DIR,
      ctx.deviceId,
      MESSAGES_DIR,
      bucket,
    ])
  }
}

/**
 * Remove conflict copies a sync client made of our own files.
 *
 * Under this layout they should not occur at all — no path has two writers —
 * so this is a net for provider quirks rather than a mechanism the design
 * depends on. Restricted to our own subtree for the same reason as above.
 */
async function sweepOwnConflictCopies(ctx: PullContext, result: PullResult): Promise<void> {
  const files = await ctx.backend.walkFiles([MIRROR_ROOT, DEVICES_DIR, ctx.deviceId])
  for (const file of files) {
    const parsed = parseRelPath(file.segments)
    if (!parsed || parsed.kind === 'head' || !parsed.conflict) continue
    await ctx.backend.removeFile(file.segments)
    result.conflictCopiesSwept++
  }
}

/** Mint a stamp for a locally-originated write during a pull-driven republish. */
export async function nextLocalStamp(deviceId: string, now: number): Promise<string> {
  const state = tick(await getHlc(), now)
  await setHlc(state)
  return formatStamp(state, deviceId)
}
