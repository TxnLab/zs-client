// The mirror engine: lifecycle, scheduling, and tab leadership.
//
// Everything here is best-effort by construction. Chatting must never block,
// stall, or surface a modal because a folder is slow, locked, unplugged, or
// out of permission — the mirror is a durability and continuity feature, not
// a dependency of the chat path. Every entry point therefore swallows its
// failures into the status object rather than propagating them.
//
// The engine deliberately knows nothing about Redux. It is handed two
// callbacks at install time — one to ask which conversations are mid-stream,
// one to announce what changed — so the conversation slice and this module
// stay independently testable and the dependency does not become a cycle.

import { detectMirrorTransports, pickMirrorDirectory } from './capability.ts'
import type { EncryptionCodec } from '../codec.ts'
import {
  allPushStates,
  clearConnection,
  getConnectedFolderId,
  getDeviceId,
  getTargetName,
  loadConnection,
  resetFolderState,
  saveConnection,
  setActiveMirrorCredential,
  setConnectedFolderId,
  setDetectedProvider,
} from './bookkeeping.ts'
import { MirrorIOError, type MirrorBackend, type MirrorErrorKind } from './backend.ts'
import {
  asMirrorDirectory,
  FsAccessBackend,
  queryPermission,
  requestPermission,
} from './backends/fs-access.ts'
import { S3Backend, type S3MirrorConfig } from './backends/s3/index.ts'
import type { S3ProviderId } from './backends/s3/providers.ts'
import { testS3Connection, type S3ConnectionTest } from './backends/s3/setup.ts'
import { companionFiles, type MirrorCompanion } from './companion.ts'
import { detectProvider, type SyncProvider } from './provider-detect.ts'
import { runPullPass, type PullContext } from './pull.ts'
import { mintTombstoneStamp, runPushPass, type ChangedRegisters, type PushContext } from './push.ts'
import { enqueueTombstone } from './bookkeeping.ts'
import { resetMirrorStatus, setMirrorStatus, type MirrorPausedReason } from './status.ts'
import { MANIFEST_NAME, MIRROR_ROOT } from './paths.ts'
import { MIRROR_VERSION } from './types.ts'

/** How long to wait after a write before pushing, so a burst becomes one pass. */
const PUSH_DEBOUNCE_MS = 750
/** Steady-state poll. Deliberately slow — focus and visibility carry the load. */
const POLL_INTERVAL_MS = 60_000

export interface MirrorHooks {
  /**
   * Conversations with a live stream or an in-flight compaction on this
   * device. Ingest skips them wholesale — a remote record landing under a
   * running stream is the ugliest race available.
   */
  getBusyConversationIds: () => Set<string>
  /** Called after records land in IndexedDB, so the UI can refresh. */
  onIngested: (conversationIds: string[], removedIds: string[]) => void
}

interface EngineState {
  mirrorCodec: EncryptionCodec
  contentCodec: EncryptionCodec
  credentialId: string
  deviceId: string
  hooks: MirrorHooks
  backend: MirrorBackend | null
  /** False until the async setup (device id) has completed. */
  ready: boolean
  isLeader: boolean
  lockAbort: AbortController | null
  releaseLeadership: (() => void) | null
  pushTimer: ReturnType<typeof setTimeout> | null
  pollTimer: ReturnType<typeof setInterval> | null
  dirtyConversations: Set<string>
  dirtyMessages: Set<string>
  changedRegisters: Map<string, ChangedRegisters>
  running: boolean
  disposed: boolean
}

let engine: EngineState | null = null

// Outside EngineState: what registers it is loaded by itself, before or after
// the engine is installed, and the engine is installed again whenever a codec
// is derived again.
let companion: MirrorCompanion | null = null
let companionDirty = false
/**
 * The sync under way. `live` is false once it is for a companion or a target
 * that is no longer the one: such a one that hangs holds up no other's.
 */
let companionRun: { live: () => boolean } | null = null

function now(): number {
  return Date.now()
}

function pushContext(state: EngineState, backend: MirrorBackend): PushContext {
  return { codec: state.mirrorCodec, backend, deviceId: state.deviceId, now }
}

function pullContext(state: EngineState, backend: MirrorBackend): PullContext {
  return {
    codec: state.mirrorCodec,
    contentCodec: state.contentCodec,
    backend,
    deviceId: state.deviceId,
    now,
  }
}

/**
 * The failures that have their own remedy.
 *
 * `null` means "no specific advice available", which the two callers resolve
 * differently — an unreachable target is unreachable, and anything else is an
 * error worth naming. Shared so a kind added to `MirrorErrorKind` gets the same
 * treatment on both paths instead of being handled on one and forgotten on the
 * other.
 */
function specificPausedReason(kind: MirrorErrorKind): MirrorPausedReason | null {
  switch (kind) {
    case 'denied':
      return 'permission-lapsed'
    case 'quota':
      return 'folder-full'
    case 'blocked':
      return 'bucket-blocked'
    case 'skew':
      return 'clock-skew'
    default:
      return null
  }
}

// Note what this does NOT touch: `connected`. A failed connection attempt and
// a failure on an established target both land here, and only the caller knows
// which — so pausing never asserts that anything is connected.
/**
 * Classify a failure into something the user can act on. Only the error's
 * NAME is ever surfaced — messages from the File System Access API can
 * contain file paths, and a path is exactly the kind of thing this app does
 * not put in front of a user or into a log.
 */
function pause(err: unknown): void {
  // Log the whole error for whoever is debugging. Only its NAME reaches the
  // UI (a File System Access message can carry a path), but swallowing it
  // entirely left a `TypeError` with no way to find out what threw — which is
  // how an unbound `showDirectoryPicker` call survived to a real browser.
  // Safe to log: these are filesystem and programming errors, never chat
  // content.
  console.error('[zs/mirror] paused', err)
  if (err instanceof MirrorIOError) {
    const specific = specificPausedReason(err.kind)
    if (specific) {
      // The error name rides along even on a specific reason: `bucket-blocked`
      // and `clock-skew` both arrive from a provider that named a code, and the
      // code is the difference between a guess and a diagnosis.
      setMirrorStatus({ phase: 'paused', pausedReason: specific, errorName: err.sourceName })
      return
    }
    // `sourceName`, not `name` — the latter is uniformly `MirrorIOError` and
    // would tell whoever is reading the status nothing at all.
    setMirrorStatus({ phase: 'paused', pausedReason: 'error', errorName: err.sourceName })
    return
  }
  setMirrorStatus({
    phase: 'paused',
    pausedReason: 'error',
    errorName: err instanceof Error ? err.name : 'Error',
  })
}

// ─── Leadership ─────────────────────────────────────────────────────

/**
 * Exactly one tab drives the folder.
 *
 * Without this, two open tabs would both push and both pull, racing on the
 * same files in this device's own subtree — the one place the layout's
 * one-writer-per-file guarantee does not extend, because "writer" there means
 * the device, not the tab.
 */
function acquireLeadership(state: EngineState): void {
  const locks = (navigator as Navigator & { locks?: LockManager }).locks
  if (!locks?.request) {
    // Web Locks exists in every browser that has showDirectoryPicker, so this
    // is a belt-and-braces path: assume leadership rather than refusing to
    // sync at all.
    state.isLeader = true
    return
  }
  // Abortable, so a teardown while the request is still QUEUED cancels it
  // rather than leaving a grant to arrive for a dead engine and hold the lock
  // against its replacement.
  const abort = new AbortController()
  state.lockAbort = abort
  void locks
    .request('zs-mirror', { mode: 'exclusive', signal: abort.signal }, async () => {
      if (state.disposed) return
      state.isLeader = true
      await new Promise<void>((resolve) => {
        // Disposal can land between the grant and this executor; resolving
        // immediately releases the lock instead of holding it for a dead
        // engine.
        if (state.disposed) {
          resolve()
          return
        }
        state.releaseLeadership = resolve
      })
      state.isLeader = false
    })
    .catch(() => {
      // AbortError when torn down before the grant arrived. Nothing to do.
    })
}

/**
 * Wait until a pass can actually run: setup finished, and this tab holds the
 * folder.
 *
 * A pass bails out silently on either condition, which is right for a timer
 * tick and badly wrong for something the user just clicked. Connecting a
 * folder before setup had finished — setup opens with an IndexedDB read, so
 * the window is small but real — produced exactly nothing: no files, no
 * error, and a status stuck on "Copying your chats…".
 *
 * Bounded, so a tab that genuinely will not get the lock still reports rather
 * than hanging.
 */
async function whenUsable(state: EngineState, timeoutMs = 2_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (state.disposed) return false
    if (state.ready && state.isLeader) return true
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  return state.ready && state.isLeader
}

// ─── Passes ─────────────────────────────────────────────────────────

/**
 * The companion's part of a pass: when it has something to send, and on the
 * passes that read every peer (`full`). It reads a file per device, so a timer
 * tick leaves it out unless another tab has saved something for it, and the
 * push after a chat turn always does.
 *
 * No pass waits for it, and it never throws. The chats have synced by now: a
 * failure here must not say they haven't, and one that never settles must not
 * keep them from syncing again. What failed is tried again on the next pass.
 */
async function syncCompanion(
  state: EngineState,
  backend: MirrorBackend,
  options: { pull: boolean; full: boolean },
): Promise<void> {
  const current = companion
  if (current === null) return
  if (companionRun?.live()) {
    // The one under way may have read the peers already.
    if (options.full) companionDirty = true
    return
  }
  const live = () => companion === current && state.backend === backend && !state.disposed
  const run = { live }
  companionRun = run
  try {
    if (!options.full && !companionDirty && !(options.pull && (await current.changed()))) return
    // Moved to another target while it asked: what is dirty is now that one's.
    if (!live()) return
    companionDirty = false
    const ctx = { codec: state.mirrorCodec, backend, deviceId: state.deviceId, live }
    await current.sync(companionFiles(ctx, current.dir))
  } catch (err) {
    if (companion === current) companionDirty = true
    // Cut off by a disconnect, it did not fail.
    if (!live()) return
    // The name alone, as in `pause`: a message can carry a path.
    console.warn('[zs/mirror] companion not synced', err instanceof Error ? err.name : 'Error')
  } finally {
    if (companionRun === run) companionRun = null
  }
}

async function runPass(
  state: EngineState,
  options: { pull: boolean; useHeadSeqSkip?: boolean; deepVerify?: boolean } = {
    pull: true,
  },
): Promise<void> {
  if (!state.backend || !state.ready || state.running || state.disposed) return
  if (!state.isLeader) {
    // Another tab holds the folder. Silently returning here is what made
    // "Check now" and "Verify folder" look broken — the user pressed a button
    // and absolutely nothing happened, with no way to find out why.
    setMirrorStatus({ phase: 'paused', pausedReason: 'another-tab', connected: true })
    return
  }

  // Captured ONCE, and every later step asks whether it is still the target.
  //
  // A pass spans many awaits, and `disconnectMirror` nulls `state.backend`
  // synchronously. Re-reading it mid-pass would throw a TypeError that
  // `pause()` reports as "Couldn't reach the folder" after a clean disconnect,
  // and that status would land after the surface was reset to idle,
  // re-pausing a mirror no longer connected to anything.
  const backend = state.backend
  const stillCurrent = () => state.backend === backend && !state.disposed

  state.running = true
  try {
    if (!(await backend.isReachable())) {
      if (!stillCurrent()) return
      const reason = await backend.unreachableReason()
      if (!stillCurrent()) return
      setMirrorStatus({
        phase: 'paused',
        pausedReason: specificPausedReason(reason) ?? 'folder-unreachable',
      })
      return
    }
    if (!stillCurrent()) return

    const dirty =
      state.dirtyConversations.size + state.dirtyMessages.size > 0
        ? {
            conversations: new Set(state.dirtyConversations),
            messages: new Set(state.dirtyMessages),
          }
        : undefined
    const changed = new Map(state.changedRegisters)
    state.dirtyConversations.clear()
    state.dirtyMessages.clear()
    state.changedRegisters.clear()

    await runPushPass(pushContext(state, backend), {
      dirty,
      changed,
      deepVerify: options.deepVerify,
    })
    // Stop working for a target the user has disconnected. Not merely a status
    // question — the pull half would go on reading and retiring files in a
    // folder this app has been told to leave alone.
    if (!stillCurrent()) return

    if (options.pull) {
      const result = await runPullPass(pullContext(state, backend), {
        useHeadSeqSkip: options.useHeadSeqSkip,
        busyConversationIds: state.hooks.getBusyConversationIds(),
      })
      if (!stillCurrent()) return
      if (!result.reachable) {
        setMirrorStatus({ phase: 'paused', pausedReason: 'folder-unreachable' })
        return
      }
      const touched = [...result.conversationsApplied]
      const removed = [...result.deletedConversations]
      if (touched.length > 0 || removed.length > 0 || result.messagesApplied > 0) {
        state.hooks.onIngested(touched, removed)
      }
    }
    void syncCompanion(state, backend, {
      pull: options.pull,
      full: options.pull && !options.useHeadSeqSkip,
    })
    // Count what this device has actually published, so an empty folder is
    // reported as empty instead of as "Up to date".
    let conversations = 0
    let messages = 0
    for (const entry of await allPushStates()) {
      if (entry.pushedFingerprint === 'deleted') continue
      if (entry.kind === 'conv') conversations++
      else messages++
    }
    if (!stillCurrent()) return
    setMirrorStatus({
      phase: 'active',
      lastCheckedAt: now(),
      pausedReason: undefined,
      mirrored: { conversations, messages },
    })
  } catch (err) {
    // A disconnect mid-pass is not a fault to report: whatever the pass was
    // holding is gone by definition, and the surface has already been reset to
    // idle by the disconnect itself.
    if (stillCurrent()) pause(err)
  } finally {
    state.running = false
  }
}

function schedulePush(state: EngineState, alsoPull = false): void {
  if (state.pushTimer) clearTimeout(state.pushTimer)
  state.pushTimer = setTimeout(() => {
    state.pushTimer = null
    // An ordinary write is push-only: no reason to re-scan every peer.
    // A DELETION passes `alsoPull`, because retiring the deleted chat's files
    // happens on the pull side — without it the bytes would linger in the
    // user's sync provider until the next focus or timer tick, which is not
    // an acceptable lag for something they explicitly asked to be gone.
    void runPass(state, { pull: alsoPull })
  }, PUSH_DEBOUNCE_MS)
}

function startTimers(state: EngineState): void {
  stopTimers(state)
  // Timer ticks may take the head-seq shortcut; the event-driven passes below
  // deliberately do not, which is what guarantees convergence even when a
  // cloud client replicates a head before the records it advertises.
  state.pollTimer = setInterval(() => {
    void runPass(state, { pull: true, useHeadSeqSkip: true })
  }, POLL_INTERVAL_MS)
  if (typeof window !== 'undefined') {
    window.addEventListener('focus', onFocus)
    document.addEventListener('visibilitychange', onVisibility)
  }
}

function stopTimers(state: EngineState): void {
  if (state.pollTimer) clearInterval(state.pollTimer)
  state.pollTimer = null
  if (state.pushTimer) clearTimeout(state.pushTimer)
  state.pushTimer = null
  if (typeof window !== 'undefined') {
    window.removeEventListener('focus', onFocus)
    document.removeEventListener('visibilitychange', onVisibility)
  }
}

function onFocus(): void {
  if (engine) void runPass(engine, { pull: true })
}

function onVisibility(): void {
  if (engine && document.visibilityState === 'visible') void runPass(engine, { pull: true })
}

// ─── Manifest ───────────────────────────────────────────────────────

/**
 * Read the folder's id, or mint one and write the manifest.
 *
 * The manifest is a deliberately contentless marker: it names no user, no
 * account and no device. Its only jobs are letting a reconnect recognise an
 * already-seeded folder, and telling a human who stumbles on the directory
 * what it is.
 *
 * The id exists so the push ledger — which records what we have already put
 * into "the folder" — can tell WHICH folder it describes. Carrying that
 * ledger to a different folder makes push skip everything as
 * already-published, and the new folder ends up with a manifest and nothing
 * else.
 *
 * Random and opaque: it identifies a folder, not a person or an account, and
 * it is the only thing in the whole layout that is not sealed. It sits in the
 * manifest because that is the one file a device may read before it knows
 * anything else about the folder.
 */
async function readOrMintFolderId(backend: MirrorBackend): Promise<string> {
  const path = [MIRROR_ROOT, MANIFEST_NAME]
  try {
    const existing = await backend.readTextFile(path)
    if (existing) {
      const parsed = JSON.parse(existing) as { id?: unknown }
      if (typeof parsed.id === 'string' && parsed.id.length > 0) return parsed.id
    }
  } catch {
    // Unreadable or malformed manifest: fall through and rewrite it. Worst
    // case the folder is treated as new and re-seeded, which is safe.
  }
  const id = Array.from(crypto.getRandomValues(new Uint8Array(8)), (b) =>
    b.toString(16).padStart(2, '0'),
  ).join('')
  await backend.writeTextFile(
    path,
    `${JSON.stringify({ format: 'zerosignal-chat-mirror', version: MIRROR_VERSION, id }, null, 2)}\n`,
  )
  return id
}

// ─── Public API ─────────────────────────────────────────────────────

export function installMirror(
  mirrorCodec: EncryptionCodec,
  contentCodec: EncryptionCodec,
  credentialId: string,
  hooks: MirrorHooks,
): void {
  // Unsupported means BOTH transports are out, which on a real browser cannot
  // happen — the bucket backend needs only `fetch`. A missing folder picker on
  // its own is not a reason to stand the mirror down; it is a reason for the UI
  // to offer the other transport. The reported reason is the folder's, since a
  // host with no `fetch` also has no `window` and both arms say the same thing.
  const transports = detectMirrorTransports()
  if (!transports.folder.supported && !transports.bucket.supported) {
    resetMirrorStatus('unsupported')
    setMirrorStatus({ unsupportedReason: transports.folder.reason })
    return
  }
  setActiveMirrorCredential(credentialId)

  // Registered SYNCHRONOUSLY, before any await. Assigning `engine` inside the
  // async body below meant a teardown that landed first — this effect re-runs
  // whenever the codec is re-derived — found `engine === null`, returned
  // early, and left the previous engine alive holding the Web Lock forever.
  // The replacement then never became leader, and since every pass silently
  // returns for a non-leader, the whole surface went dead with no error.
  const state: EngineState = {
    mirrorCodec,
    contentCodec,
    credentialId,
    deviceId: '',
    hooks,
    backend: null,
    ready: false,
    isLeader: false,
    lockAbort: null,
    releaseLeadership: null,
    pushTimer: null,
    pollTimer: null,
    dirtyConversations: new Set(),
    dirtyMessages: new Set(),
    changedRegisters: new Map(),
    running: false,
    disposed: false,
  }
  engine = state

  void (async () => {
    state.deviceId = await getDeviceId()
    if (state.disposed) return
    state.ready = true
    acquireLeadership(state)

    // The user can connect a folder while this setup is still in flight — it
    // opens with an IndexedDB read, which is ample time to click "Choose
    // folder…". Restoring the stored connection on top of that would clobber
    // the live one with a copy round-tripped through IndexedDB, and re-run a
    // pass against it.
    if (state.backend) return

    const stored = await loadConnection(state.mirrorCodec)
    if (state.disposed || state.backend) return
    if (!stored) {
      resetMirrorStatus('idle')
      return
    }

    if (stored.kind === 's3') {
      // No permission question to ask: credentials work until they are
      // revoked, and there is no gesture that could re-grant them. So the
      // bucket is adopted unconditionally and the first pass finds out whether
      // it is reachable — which is also what arms the retry timers for a bucket
      // that is merely offline right now.
      const bucket = new S3Backend(stored.config)
      const bucketName = (await getTargetName()) ?? bucket.label
      if (state.disposed || state.backend) return
      state.backend = bucket
      setMirrorStatus({ phase: 'active', connected: true, backend: 's3', targetName: bucketName })
      startTimers(state)
      await runPass(state, { pull: true })
      return
    }

    const backend = new FsAccessBackend(asMirrorDirectory(stored.handle))
    const targetName = (await getTargetName()) ?? backend.label
    // A persisted handle typically comes back in `prompt` after a browser
    // restart, and only a user gesture can restore it — so this surfaces as a
    // Reconnect affordance rather than a silent retry.
    //
    // Deliberately the permission question ALONE, not `isReachable()`. A
    // folder that is merely unreachable — an unplugged drive, a sync client
    // that has not started yet — must still be adopted here, because adopting
    // it is what starts the timers that let it recover on its own once it
    // comes back. Refusing to adopt would strand the mirror until the user
    // intervened, for a condition that routinely resolves itself.
    if ((await queryPermission(asMirrorDirectory(stored.handle))) !== 'granted') {
      // Connected — the folder is chosen and remembered — but not usable
      // until the user re-grants access with a gesture.
      setMirrorStatus({
        phase: 'paused',
        pausedReason: 'permission-lapsed',
        connected: true,
        backend: 'fs-access',
        targetName,
      })
      return
    }
    // Re-checked at the point of assignment, not just before the reads above:
    // every `await` in this function is a window in which the user can finish
    // connecting a folder, and taking the last check as still valid is how
    // the live handle got replaced by an IndexedDB round-trip of itself.
    if (state.disposed || state.backend) return
    state.backend = backend
    setMirrorStatus({ phase: 'active', connected: true, backend: 'fs-access', targetName })
    startTimers(state)
    await runPass(state, { pull: true })
  })()
}

export function dropMirror(): void {
  const state = engine
  engine = null
  if (!state) return
  state.disposed = true
  stopTimers(state)
  // Cancel a still-queued request AND release a held one. Skipping either
  // strands the lock and leaves the next engine permanently non-leader.
  state.lockAbort?.abort()
  state.releaseLeadership?.()
  state.releaseLeadership = null
  state.isLeader = false
  setActiveMirrorCredential(null)
  resetMirrorStatus('idle')
}

/** Must be called from a user gesture — the picker is refused otherwise. */
export async function connectFolder(): Promise<void> {
  const state = engine
  if (!state) return
  setMirrorStatus({ phase: 'connecting' })
  try {
    const picked = await pickMirrorDirectory()
    if (!picked) {
      setMirrorStatus({ phase: 'idle' })
      return
    }
    const root = asMirrorDirectory(picked)
    if ((await requestPermission(root)) !== 'granted') {
      // Refused at the prompt: nothing was saved, so this is a failed attempt
      // rather than a connected folder awaiting a re-grant. `backend` is still
      // set, because the control picks the wording from it — without it a
      // refused folder prompt would be described in the bucket's vocabulary.
      setMirrorStatus({
        phase: 'paused',
        pausedReason: 'permission-lapsed',
        connected: false,
        backend: 'fs-access',
      })
      return
    }
    // Provider recognition reads the picked folder's own entries and leaf name,
    // neither of which is port surface — a bucket has no Dropbox marker file.
    // So it stays on the raw handle rather than being widened for one caller.
    const detection = await detectProvider(root)
    const backend = new FsAccessBackend(root)
    await saveConnection({ kind: 'fs-access', handle: picked }, picked.name, state.mirrorCodec)
    await setDetectedProvider(detection.provider)

    // Whose folder is this? If it is not the one the push ledger describes,
    // that ledger is worse than useless — it would claim every record is
    // already published and this folder would receive nothing.
    const folderId = await readOrMintFolderId(backend)
    if ((await getConnectedFolderId()) !== folderId) {
      await resetFolderState()
      await setConnectedFolderId(folderId)
    }

    state.backend = backend
    setMirrorStatus({
      phase: 'seeding',
      connected: true,
      backend: 'fs-access',
      targetName: picked.name,
      provider: detection.provider,
      providerConfidence: detection.confidence,
    })
    startTimers(state)
    // Wait for the engine to be usable before seeding. Without this the very
    // first pass — the one that copies an existing archive into a folder the
    // user just chose — could bail out silently and leave the folder empty.
    await whenUsable(state)
    // First pass is the whole archive in both directions: seed what we have,
    // and ingest whatever another device already put there.
    await runPass(state, { pull: true, deepVerify: true })
  } catch (err) {
    pause(err)
  }
}

/**
 * Connect a bucket. No gesture required — unlike the picker, nothing here needs
 * one — but the same shape otherwise: prove it works, remember it, seed it.
 *
 * The probe runs FIRST and its result is returned, which is what lets one code
 * path serve both "Test connection" and "Connect": a form that tested green and
 * then failed on connect would be the worst possible outcome for a feature
 * whose whole difficulty is diagnosing why it did not work. Nothing is
 * persisted unless all four operations succeed, so a failed attempt leaves no
 * credentials behind.
 */
export async function connectBucket(
  config: S3MirrorConfig,
  providerId: S3ProviderId = 'other',
): Promise<S3ConnectionTest> {
  const state = engine
  if (!state) return { ok: false, kind: 'other', sourceName: 'MirrorNotInstalled' }
  setMirrorStatus({ phase: 'connecting' })

  // No `onStep` here, deliberately. Every caller has already run the probe and
  // shown the user five green ticks; this second pass exists so nothing is
  // persisted that has not just been verified, and reporting its progress would
  // reset those ticks for a reason the user cannot see. The re-run shows on the
  // button instead.
  const test = await testS3Connection(config)
  if (!test.ok) {
    setMirrorStatus({
      phase: 'paused',
      // A failed attempt, so NOT connected — the same distinction the folder
      // path draws, and the reason the control must not render bucket
      // furniture for a bucket it never reached.
      connected: false,
      backend: 's3',
      pausedReason: (test.kind && specificPausedReason(test.kind)) || 'error',
      errorName: test.sourceName,
    })
    return test
  }

  try {
    const backend = new S3Backend(config)
    await saveConnection({ kind: 's3', config, providerId }, backend.label, state.mirrorCodec)

    // Same question the folder path asks, for the same reason: a push ledger
    // that describes a different target would claim every record is already
    // published and this one would receive nothing.
    const folderId = await readOrMintFolderId(backend)
    if ((await getConnectedFolderId()) !== folderId) {
      await resetFolderState()
      await setConnectedFolderId(folderId)
    }

    state.backend = backend
    setMirrorStatus({
      phase: 'seeding',
      connected: true,
      backend: 's3',
      targetName: backend.label,
      // Provider recognition is a folder concept — a bucket has no Dropbox
      // marker to find. Cleared rather than left, so a bucket connected after a
      // folder does not inherit the folder's badge.
      provider: undefined,
      providerConfidence: undefined,
      pausedReason: undefined,
    })
    startTimers(state)

    // The seed runs BEHIND this call, unlike the folder path above.
    //
    // The first pass is the whole archive in both directions; over a network it
    // is minutes of uploads, and the wizard holds its Connect button in
    // "Connecting…" until this function returns. Awaiting it made a connection
    // that had already succeeded look hung for over a minute — on the way to a
    // Done screen whose own copy says the copying happens behind it ("Your
    // history is being copied across now — it appears as it arrives"). What has
    // to be finished when this returns is the CONNECTION: probed, sealed,
    // persisted, live. A seeding failure is not a connection failure either;
    // `runPass` pauses the mirror itself, which is the surface that reports one.
    //
    // The folder path still waits, because a local seed is disk-speed and its
    // caller has no Done screen to narrate the copying from.
    void (async () => {
      // Still awaited, just inside the background task: without it the very
      // first pass can bail out silently and leave the bucket empty.
      await whenUsable(state)
      await runPass(state, { pull: true, deepVerify: true })
    })()
  } catch (err) {
    pause(err)
    return {
      ok: false,
      kind: err instanceof MirrorIOError ? err.kind : 'other',
      sourceName: err instanceof MirrorIOError ? err.sourceName : 'Error',
    }
  }
  return test
}

/**
 * The connected bucket's configuration, for handing to another device.
 *
 * Reads the stored connection rather than the live backend, because the
 * backend deliberately keeps the config private to its client — and because
 * what should travel is what this device would itself restore from, not
 * whatever a running object happens to hold.
 *
 * Returns null for a folder, for no connection, and for a sealed connection
 * this profile can no longer open. All three mean the same thing to the caller:
 * there is nothing here to share.
 */
export async function exportBucketConnection(): Promise<{
  config: S3MirrorConfig
  providerId: S3ProviderId
} | null> {
  const state = engine
  if (!state) return null
  const stored = await loadConnection(state.mirrorCodec)
  if (stored?.kind !== 's3') return null
  return { config: stored.config, providerId: stored.providerId ?? 'other' }
}

/** Also a gesture-only path: re-granting a lapsed permission needs a click. */
export async function reconnectFolder(): Promise<void> {
  const state = engine
  if (!state) return
  try {
    const stored = await loadConnection(state.mirrorCodec)
    if (!stored) {
      setMirrorStatus({ phase: 'idle' })
      return
    }
    // Bucket credentials cannot lapse and there is no prompt to re-answer, so
    // there is nothing for this path to do. The control hides itself for a
    // bucket (`reconnect` is absent from that backend); this guard is what
    // makes the module safe regardless of what the UI does.
    if (stored.kind !== 'fs-access') return
    const root = asMirrorDirectory(stored.handle)
    if ((await requestPermission(root)) !== 'granted') {
      // Still connected — the folder is remembered — just still not permitted.
      setMirrorStatus({ phase: 'paused', pausedReason: 'permission-lapsed', connected: true })
      return
    }
    state.backend = new FsAccessBackend(root)
    setMirrorStatus({
      phase: 'active',
      connected: true,
      backend: 'fs-access',
      pausedReason: undefined,
    })
    startTimers(state)
    await whenUsable(state)
    await runPass(state, { pull: true })
  } catch (err) {
    pause(err)
  }
}

/**
 * Stop syncing here. Never touches the target's files — disconnecting is not
 * deleting, and the folder or bucket may hold the only copy of some of that
 * history. The push ledger survives too, so reconnecting does not re-upload
 * everything.
 *
 * This is also how a user switches transports: disconnect, then connect the
 * other one. Deliberately not a swap — the two targets hold independent trees
 * and independent ledgers, and quietly moving from one to the other would seed
 * the second from scratch while the first stopped receiving updates without
 * anyone being told.
 */
export async function disconnectMirror(): Promise<void> {
  const state = engine
  if (state) {
    stopTimers(state)
    state.backend = null
  }
  await clearConnection()
  resetMirrorStatus('idle')
}

export async function syncNow(): Promise<void> {
  if (!engine) return
  // Explicit user action: wait for the engine rather than no-opping, which is
  // what made this button look broken.
  await whenUsable(engine)
  await runPass(engine, { pull: true })
}

/** The deep pass: re-reads every local record to catch out-of-band mutation. */
export async function verifyMirror(): Promise<void> {
  if (!engine) return
  await whenUsable(engine)
  await runPass(engine, { pull: true, deepVerify: true })
}

// ─── Tee entry points ───────────────────────────────────────────────

/**
 * A local write happened. Purely a latency hint — the reconciler would find
 * this record anyway on its next full pass, which is what keeps write paths
 * that never heard of the mirror (chat forking, backup restore, the account
 * carry) from silently failing to sync.
 */
export function noteDirty(kind: 'conv' | 'msg', id: string, changed?: ChangedRegisters): void {
  const state = engine
  if (!state || !state.backend) return
  if (kind === 'conv') {
    state.dirtyConversations.add(id)
    if (changed) state.changedRegisters.set(id, changed)
  } else {
    state.dirtyMessages.add(id)
  }
  schedulePush(state)
}

/**
 * Has the mirror carry `next` beside the chats (./companion), starting with a
 * pass if a target is connected. Returns what stops it, which does nothing once
 * another has taken its place.
 */
export function setMirrorCompanion(next: MirrorCompanion): () => void {
  companion = next
  noteCompanionDirty()
  return () => {
    if (companion !== next) return
    companion = null
    companionDirty = false
  }
}

/** The companion has something to send. */
export function noteCompanionDirty(): void {
  if (companion === null) return
  companionDirty = true
  // A pass is due anyway with a chat write or a deletion waiting, and starting
  // the wait again here would drop the deletion's pull.
  if (engine?.backend && !engine.pushTimer) schedulePush(engine)
}

/**
 * The user deleted something. Unlike `noteDirty` this is NOT optional: the
 * reconciler is forbidden from inferring deletion from absence, so this
 * journal is the only thing that will ever carry the deletion to the user's
 * other machines.
 *
 * Called BEFORE the record leaves IndexedDB. A crash in between then leaves a
 * tombstone for a record that is still present locally, and the next pass
 * deletes it locally too — consistent. The reverse order could lose the
 * deletion outright.
 */
export async function journalDelete(
  kind: 'conv' | 'msg',
  id: string,
  conversationId?: string,
): Promise<void> {
  const state = engine
  if (!state) return
  try {
    await enqueueTombstone({
      kind,
      id,
      conversationId,
      at: new Date().toISOString(),
      stamp: await mintTombstoneStamp(state.deviceId, now()),
      flushed: false,
      attempts: 0,
    })
    if (state.backend) schedulePush(state, true)
  } catch {
    // Warn-only: a mirror hiccup must never unwind the user's delete or the
    // stream it happened during. The outbox is retried on every later pass.
  }
}

export function mirrorIsConnected(): boolean {
  return engine?.backend != null
}

export type { SyncProvider }
