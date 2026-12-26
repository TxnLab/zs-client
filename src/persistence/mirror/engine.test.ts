import 'fake-indexeddb/auto'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { identityCodec } from '../codec'
import { clearAll, putConversationRecord, putMessageRecord, setActiveCredentialId } from '../idb'
import {
  deleteMirrorDb,
  getMeta,
  setActiveMirrorCredential,
  setMeta,
  type MirrorConnection,
} from './bookkeeping'
import { createFakeBucket } from './backends/s3/fake-bucket'
import {
  connectBucket,
  connectFolder,
  disconnectMirror,
  dropMirror,
  exportBucketConnection,
  installMirror,
  journalDelete,
  mirrorIsConnected,
  noteCompanionDirty,
  noteDirty,
  reconnectFolder,
  setMirrorCompanion,
  syncNow,
} from './engine'
import type { CompanionFiles } from './companion'
import { getMirrorStatus, resetMirrorStatus } from './status'
import { createFakeFs } from './test-helpers'

/**
 * Drive `loadConnection` directly instead of round-tripping a handle through
 * IndexedDB.
 *
 * A real `FileSystemDirectoryHandle` is a platform object: structured clone
 * preserves its behaviour, which is the entire reason the connection can be
 * persisted at all. `fake-indexeddb` clones the in-memory fake into a plain
 * object and strips its methods, so a saved fake comes back inert — the
 * restore path would then be exercising the clone's limitations rather than
 * the engine's logic. `null` means "nothing stored"; `undefined` defers to the
 * real implementation, so every other test in this file is unaffected.
 *
 * `vi.mock` is hoisted above the imports regardless of where it is written, so
 * this reads in source order without changing what executes first.
 */
let storedConnection: MirrorConnection | null | undefined
vi.mock('./bookkeeping', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./bookkeeping')>()
  return {
    ...actual,
    loadConnection: async (codec: Parameters<typeof actual.loadConnection>[0]) =>
      storedConnection === undefined ? actual.loadConnection(codec) : storedConnection,
  }
})

// The engine had no tests, and both of the bugs that reached a real browser
// lived here. The one this file exists for: `engine` was assigned inside an
// async body, so a teardown arriving first found it null, returned early, and
// left the previous engine alive holding the Web Lock — after which the
// replacement never became leader, and since a non-leader pass returned
// silently, every button in Settings appeared to be dead.

const CRED = 'test-credential'

interface FakeLocks {
  heldNames: () => string[]
  grants: () => number
  request: (
    name: string,
    options: { mode?: string; signal?: AbortSignal },
    callback: () => Promise<void>,
  ) => Promise<void>
}

/** Web Locks stand-in with the queueing behaviour that matters here. */
function installFakeLocks(): FakeLocks {
  const held = new Set<string>()
  const waiters = new Map<string, Array<() => void>>()
  let grants = 0

  const manager: FakeLocks = {
    heldNames: () => [...held],
    grants: () => grants,
    async request(name, options, callback) {
      if (options.signal?.aborted) throw new DOMException('aborted', 'AbortError')
      if (held.has(name)) {
        await new Promise<void>((resolve, reject) => {
          const queue = waiters.get(name) ?? []
          queue.push(resolve)
          waiters.set(name, queue)
          options.signal?.addEventListener('abort', () => {
            waiters.set(
              name,
              (waiters.get(name) ?? []).filter((w) => w !== resolve),
            )
            reject(new DOMException('aborted', 'AbortError'))
          })
        })
      }
      held.add(name)
      grants++
      try {
        await callback()
      } finally {
        held.delete(name)
        const next = (waiters.get(name) ?? []).shift()
        if (next) next()
      }
    },
  }
  vi.stubGlobal('navigator', { locks: manager })
  return manager
}

function installSupportedEnvironment(handle: unknown) {
  vi.stubGlobal('window', {
    isSecureContext: true,
    showDirectoryPicker() {
      return Promise.resolve(handle)
    },
    addEventListener: () => {},
    removeEventListener: () => {},
  })
  vi.stubGlobal(
    'FileSystemFileHandle',
    class {
      createWritable() {}
    },
  )
  vi.stubGlobal('document', { addEventListener: () => {}, removeEventListener: () => {} })
}

const hooks = {
  getBusyConversationIds: () => new Set<string>(),
  onIngested: () => {},
}

/**
 * `installMirror` settles asynchronously (it reads the device id and the
 * stored handle from IndexedDB), and settling with no stored folder lands on
 * 'idle'. Starting from a DIFFERENT phase is what makes that a real signal —
 * waiting for 'idle' from 'idle' returns immediately and races the setup.
 */
async function installAndSettle() {
  resetMirrorStatus('connecting')
  installMirror(identityCodec(), identityCodec(), CRED, hooks)
  await vi.waitFor(() => expect(getMirrorStatus().phase).toBe('idle'))
}

beforeEach(async () => {
  setActiveCredentialId(CRED)
  setActiveMirrorCredential(CRED)
  storedConnection = undefined
  await clearAll()
  await deleteMirrorDb(CRED)
  resetMirrorStatus('idle')
})

afterEach(() => {
  dropMirror()
  vi.unstubAllGlobals()
})

describe('mirror/engine — adopting a stored connection', () => {
  /**
   * Install and wait for the stored connection to be adopted. Deliberately not
   * `installAndSettle`, which waits for 'idle' — the phase reached only when
   * there is NO stored connection.
   */
  async function installAndAdopt() {
    resetMirrorStatus('connecting')
    installMirror(identityCodec(), identityCodec(), CRED, hooks)
    await vi.waitFor(() => expect(getMirrorStatus().phase).not.toBe('connecting'))
  }

  it('reconnects a folder saved in a previous session', async () => {
    // The whole reason the handle is persisted: a browser restart must not
    // mean re-picking the folder. Every other test here connects within one
    // session, so this path — installMirror finding a stored connection —
    // ran in no test at all.
    installFakeLocks()
    const fs = createFakeFs('ZeroSignal')
    installSupportedEnvironment(fs.root)
    storedConnection = {
      kind: 'fs-access',
      handle: fs.root as unknown as FileSystemDirectoryHandle,
    }

    await installAndAdopt()

    expect(getMirrorStatus().phase).toBe('active')
    expect(getMirrorStatus().connected).toBe(true)
    expect(getMirrorStatus().targetName).toBe('ZeroSignal')
    expect(mirrorIsConnected()).toBe(true)
  })

  it('asks for a gesture when the stored grant has lapsed', async () => {
    installFakeLocks()
    const fs = createFakeFs('ZeroSignal')
    installSupportedEnvironment(fs.root)
    storedConnection = {
      kind: 'fs-access',
      handle: fs.root as unknown as FileSystemDirectoryHandle,
    }
    fs.setPermission('prompt')

    await installAndAdopt()

    // Connected — the folder is remembered — but not usable until the user
    // re-grants. `connected` must stay true or the UI offers "Choose folder…"
    // instead of "Reconnect".
    expect(getMirrorStatus().phase).toBe('paused')
    expect(getMirrorStatus().pausedReason).toBe('permission-lapsed')
    expect(getMirrorStatus().connected).toBe(true)
  })

  it('still adopts a folder that is merely unreachable, so it can recover alone', async () => {
    // An unplugged drive or a sync client that has not started yet resolves
    // itself. Refusing to adopt would strand the mirror until the user
    // intervened, because adopting is what starts the timers.
    installFakeLocks()
    const fs = createFakeFs('ZeroSignal')
    installSupportedEnvironment(fs.root)
    storedConnection = {
      kind: 'fs-access',
      handle: fs.root as unknown as FileSystemDirectoryHandle,
    }
    fs.unmount()

    await installAndAdopt()

    expect(mirrorIsConnected()).toBe(true)
  })
})

describe('mirror/engine — pausing tells the user which problem they have', () => {
  async function connectedFs() {
    installFakeLocks()
    const fs = createFakeFs('ZeroSignal')
    installSupportedEnvironment(fs.root)
    await installAndSettle()
    await connectFolder()
    expect(getMirrorStatus().phase).toBe('active')
    return fs
  }

  it('separates a lapsed grant from a folder that is gone', async () => {
    // "Reconnect this folder" and "this folder is gone" send the user hunting
    // different problems. The backend's `unreachableReason()` is pinned in
    // fs-access.test.ts; this pins what the engine does with the answer.
    const fs = await connectedFs()

    fs.setPermission('prompt')
    await syncNow()
    expect(getMirrorStatus().pausedReason).toBe('permission-lapsed')

    fs.setPermission('granted')
    fs.unmount()
    await syncNow()
    expect(getMirrorStatus().pausedReason).toBe('folder-unreachable')
  })

  /** A record that has not been pushed yet, so the next pass must write it. */
  async function pendingRecord(id: string) {
    await putConversationRecord({
      id,
      createdAt: '2026-08-01T00:00:00.000Z',
      updatedAt: '2026-08-01T00:00:00.000Z',
      dirty: false,
      encrypted: `ct-${id}`,
    })
  }

  it('offers Reconnect when the grant is revoked mid-pass, not a dead-end error', async () => {
    // Distinct from the test above, and the distinction is easy to miss.
    // There, `setPermission('prompt')` makes `isReachable()` false and the
    // pass is diverted at the reachability check into `unreachableReason()` —
    // `pause()` is never reached. Here the folder IS reachable and the grant
    // dies on the write, so the answer has to come from `pause()`'s own kind
    // switch. Two independent paths produce 'permission-lapsed'; without this
    // only one of them is pinned, and the second reads as covered.
    installFakeLocks()
    const fs = createFakeFs('ZeroSignal')
    installSupportedEnvironment(fs.root)
    await pendingRecord('conv-a')
    await installAndSettle()
    await connectFolder()
    expect(getMirrorStatus().phase).toBe('active')

    // The device id is minted at runtime; read it off the tree the seed pass
    // just wrote rather than guessing.
    const seeded = fs.paths().find((p) => p.includes('/conversations/'))
    expect(seeded).toBeDefined()
    const deviceDir = seeded!.slice(0, seeded!.indexOf('/conversations/'))

    await pendingRecord('conv-revoked')
    fs.failNextWrite(`${deviceDir}/conversations/conv-revoked.age`, 'NotAllowedError')

    await syncNow()

    expect(getMirrorStatus().pausedReason).toBe('permission-lapsed')
  })

  it('reports a full folder as full rather than as a generic error', async () => {
    // A write failure escapes runPushPass into `pause()`, which is the only
    // consumer of MirrorIOError.kind outside push and pull. "The folder is
    // full" is actionable; "something went wrong" is not.
    const fs = await connectedFs()
    await pendingRecord('conv-full')
    fs.fillDisk()

    await syncNow()

    expect(getMirrorStatus().phase).toBe('paused')
    expect(getMirrorStatus().pausedReason).toBe('folder-full')
  })

  it('surfaces an unclassified failure under its underlying name', async () => {
    // `errorName` must be the UNDERLYING name. Reporting `MirrorIOError` for
    // everything would tell whoever reads the status nothing at all — which is
    // the whole reason `sourceName` exists alongside `kind`.
    installFakeLocks()
    const fs = createFakeFs('ZeroSignal')
    installSupportedEnvironment(fs.root)
    await pendingRecord('conv-a')
    await installAndSettle()
    await connectFolder()
    expect(getMirrorStatus().phase).toBe('active')

    // The device id is minted at runtime, so read it back off the tree the
    // seed pass just wrote rather than guessing it.
    const seeded = fs.paths().find((p) => p.includes('/conversations/'))
    expect(seeded).toBeDefined()
    const deviceDir = seeded!.slice(0, seeded!.indexOf('/conversations/'))

    await pendingRecord('conv-b')
    // `failNextWrite` throws InvalidStateError, which maps to no kind and so
    // must fall through to the generic branch carrying its real name.
    fs.failNextWrite(`${deviceDir}/conversations/conv-b.age`)

    await syncNow()

    expect(getMirrorStatus().phase).toBe('paused')
    expect(getMirrorStatus().pausedReason).toBe('error')
    expect(getMirrorStatus().errorName).toBe('InvalidStateError')
  })

  it('stays idle when the user presses Check now with no folder connected', async () => {
    // Assert the STATUS, not that the call resolves. `runPass` wraps its body
    // in `catch (err) { pause(err) }`, so without the `!state.backend` guard
    // the null deref is swallowed and `syncNow()` still resolves cleanly —
    // a resolution assertion passes straight through the bug. What the user
    // actually sees is the mirror flipping from idle to a hard error state
    // they can do nothing about.
    installFakeLocks()
    installSupportedEnvironment(createFakeFs('ZeroSignal').root)
    await installAndSettle()

    await syncNow()

    expect(getMirrorStatus().phase).toBe('idle')
    expect(getMirrorStatus().pausedReason).toBeUndefined()
  })
})

describe('mirror/engine — seeding an existing archive', () => {
  it('writes existing chats into a folder connected after the fact', async () => {
    // The first thing any real user does: they already have history, then
    // connect a folder. Every push test drives `runPushPass` directly, so
    // this path — through the actual connect — was never covered.
    installFakeLocks()
    const fs = createFakeFs('ZeroSignal')
    installSupportedEnvironment(fs.root)

    await putConversationRecord({
      id: 'conv-1',
      createdAt: '2026-08-01T00:00:00.000Z',
      updatedAt: '2026-08-01T00:00:00.000Z',
      dirty: false,
      encrypted: 'ct-conv',
    })
    await putMessageRecord({
      id: 'msg-1',
      conversationId: 'conv-1',
      role: 'assistant',
      createdAt: '2026-08-01T00:00:00.000Z',
      terminalReason: 'completed-clean',
      dirty: false,
      encrypted: 'ct-msg',
    })

    await installAndSettle()
    await connectFolder()

    expect(getMirrorStatus().phase).toBe('active')
    expect(fs.paths().some((p) => p.includes('/conversations/conv-1.age'))).toBe(true)
    expect(fs.paths().some((p) => p.includes('/messages/'))).toBe(true)
  })

  it('seeds even when connected before setup has finished', async () => {
    // The silent no-op. A pass bails out when setup is incomplete — correct
    // for a timer tick, badly wrong for a button the user just pressed. It
    // wrote no files and raised no error, leaving the status on "Copying your
    // chats…" over an empty folder.
    installFakeLocks()
    const fs = createFakeFs('ZeroSignal')
    installSupportedEnvironment(fs.root)

    await putConversationRecord({
      id: 'conv-1',
      createdAt: '2026-08-01T00:00:00.000Z',
      updatedAt: '2026-08-01T00:00:00.000Z',
      dirty: false,
      encrypted: 'ct-conv',
    })

    // No settle: connect immediately, racing the async setup.
    resetMirrorStatus('connecting')
    installMirror(identityCodec(), identityCodec(), CRED, hooks)
    await connectFolder()

    expect(fs.paths().some((p) => p.includes('/conversations/conv-1.age'))).toBe(true)
    expect(getMirrorStatus().phase).toBe('active')
  })

  it('seeds a DIFFERENT folder after disconnecting from one', async () => {
    // Disconnect deliberately keeps the push ledger so reconnecting the same
    // folder does not re-upload the archive. For a NEW folder that is exactly
    // wrong: the ledger claims every record is already published, push skips
    // all of them, and the folder gets a manifest and nothing else.
    installFakeLocks()
    const first = createFakeFs('First')
    installSupportedEnvironment(first.root)

    await putConversationRecord({
      id: 'conv-1',
      createdAt: '2026-08-01T00:00:00.000Z',
      updatedAt: '2026-08-01T00:00:00.000Z',
      dirty: false,
      encrypted: 'ct-conv',
    })

    await installAndSettle()
    await connectFolder()
    expect(first.paths().some((p) => p.includes('/conversations/conv-1.age'))).toBe(true)

    await disconnectMirror()

    // A brand-new, empty folder.
    const second = createFakeFs('Second')
    installSupportedEnvironment(second.root)
    await connectFolder()

    expect(second.paths()).toContain('zs-chats/manifest.json')
    expect(second.paths().some((p) => p.includes('/conversations/conv-1.age'))).toBe(true)
    expect(getMirrorStatus().mirrored).toEqual({ conversations: 1, messages: 0 })
  })

  it('does NOT re-upload when the same folder is reconnected', async () => {
    // The other half: the ledger exists precisely so this case stays cheap.
    installFakeLocks()
    const fs = createFakeFs('ZeroSignal')
    installSupportedEnvironment(fs.root)

    await putConversationRecord({
      id: 'conv-1',
      createdAt: '2026-08-01T00:00:00.000Z',
      updatedAt: '2026-08-01T00:00:00.000Z',
      dirty: false,
      encrypted: 'ct-conv',
    })

    await installAndSettle()
    await connectFolder()
    await disconnectMirror()

    fs.resetStats()
    await connectFolder()

    expect(fs.stats().writes).toBeLessThan(3)
  })

  it('reports an empty folder as empty, not as up to date', async () => {
    // "Up to date" over a folder containing nothing is the report that made
    // a failed seed invisible.
    installFakeLocks()
    installSupportedEnvironment(createFakeFs('ZeroSignal').root)

    await installAndSettle()
    await connectFolder()

    expect(getMirrorStatus().mirrored).toEqual({ conversations: 0, messages: 0 })
  })

  it('reports what it actually mirrored', async () => {
    installFakeLocks()
    installSupportedEnvironment(createFakeFs('ZeroSignal').root)

    await putConversationRecord({
      id: 'conv-1',
      createdAt: '2026-08-01T00:00:00.000Z',
      updatedAt: '2026-08-01T00:00:00.000Z',
      dirty: false,
      encrypted: 'ct-conv',
    })
    await putMessageRecord({
      id: 'msg-1',
      conversationId: 'conv-1',
      role: 'assistant',
      createdAt: '2026-08-01T00:00:00.000Z',
      terminalReason: 'completed-clean',
      dirty: false,
      encrypted: 'ct-msg',
    })

    await installAndSettle()
    await connectFolder()

    expect(getMirrorStatus().mirrored).toEqual({ conversations: 1, messages: 1 })
  })
})

describe('mirror/engine — leadership lifecycle', () => {
  it('connects and runs a pass', async () => {
    installFakeLocks()
    const fs = createFakeFs('ZeroSignal')
    installSupportedEnvironment(fs.root)

    await installAndSettle()
    await connectFolder()

    expect(fs.paths()).toContain('zs-chats/manifest.json')
    expect(mirrorIsConnected()).toBe(true)
    expect(getMirrorStatus().phase).toBe('active')
    expect(getMirrorStatus().targetName).toBe('ZeroSignal')
  })

  it('does not clobber a folder connected while setup is still in flight', async () => {
    // Setup opens with an IndexedDB read, which is ample time for the user to
    // click "Choose folder…". Restoring the stored handle afterwards replaced
    // the live handle with a copy round-tripped through IndexedDB and re-ran
    // a pass against it — the connect the user just performed, silently
    // undone from underneath them.
    installFakeLocks()
    const fs = createFakeFs('ZeroSignal')
    installSupportedEnvironment(fs.root)

    // Seed a stored handle so the restore path has something to restore.
    await installAndSettle()
    await connectFolder()
    dropMirror()

    resetMirrorStatus('connecting')
    installMirror(identityCodec(), identityCodec(), CRED, hooks)
    // Connect without waiting for setup to finish — the race.
    await connectFolder()

    expect(mirrorIsConnected()).toBe(true)
    await vi.waitFor(() => expect(getMirrorStatus().phase).toBe('active'))
    expect(getMirrorStatus().pausedReason).toBeUndefined()
  })

  it('releases the lock when torn down, so a replacement can take it', async () => {
    const locks = installFakeLocks()
    installSupportedEnvironment(createFakeFs('ZeroSignal').root)

    await installAndSettle()
    await vi.waitFor(() => expect(locks.heldNames()).toContain('zs-mirror'))

    dropMirror()
    await vi.waitFor(() => expect(locks.heldNames()).not.toContain('zs-mirror'))

    await installAndSettle()
    await connectFolder()
    expect(getMirrorStatus().phase).toBe('active')
  })

  it('does not strand the lock when torn down mid-setup', async () => {
    // The exact failure. The engine used to be registered only AFTER an
    // await, so a teardown landing in that window found nothing to tear down,
    // the half-built engine went on to take the lock and keep it, and its
    // replacement queued behind it forever.
    //
    // Counting grants cannot show this — one engine holds it either way. Only
    // running a pass reveals WHICH, because a non-leader pass bails out.
    installFakeLocks()
    installSupportedEnvironment(createFakeFs('ZeroSignal').root)

    installMirror(identityCodec(), identityCodec(), CRED, hooks)
    dropMirror() // immediately — inside the async-setup window
    await installAndSettle()

    await connectFolder()
    await syncNow()

    expect(getMirrorStatus().pausedReason).not.toBe('another-tab')
    expect(getMirrorStatus().phase).toBe('active')
  })

  it('reports another tab holding the folder rather than doing nothing', async () => {
    // A non-leader pass used to return with no state change and no error,
    // which is what made "Check now" and "Verify folder" look broken.
    const locks = installFakeLocks()
    installSupportedEnvironment(createFakeFs('ZeroSignal').root)

    // Another tab already owns the folder and never lets go.
    let foreignHolds!: () => void
    void locks.request('zs-mirror', {}, () => new Promise<void>((r) => (foreignHolds = r)))
    await vi.waitFor(() => expect(locks.heldNames()).toContain('zs-mirror'))

    await installAndSettle()
    await connectFolder()

    expect(getMirrorStatus().phase).toBe('paused')
    expect(getMirrorStatus().pausedReason).toBe('another-tab')
    foreignHolds()
  })
})

describe('mirror/engine — connecting a bucket', () => {
  /**
   * The bucket backend builds its own `S3Client`, whose default transport
   * resolves `fetch` at call time — so stubbing the global is what puts the
   * in-memory bucket underneath the real signing, XML and error-mapping code
   * rather than underneath a stub of it.
   */
  function installFakeBucket() {
    const bucket = createFakeBucket('zs-bucket')
    vi.stubGlobal('fetch', bucket.fetch)
    return bucket
  }

  const CONFIG = {
    endpoint: 'https://s3.example.com',
    region: 'us-east-1',
    bucket: 'zs-bucket',
    accessKeyId: 'AKIAEXAMPLE',
    secretAccessKey: 'secret',
    forcePathStyle: true,
  }

  it('seeds an existing archive into the bucket', async () => {
    installFakeLocks()
    installSupportedEnvironment({})
    const bucket = installFakeBucket()

    await putConversationRecord({
      id: 'conv-1',
      createdAt: '2026-08-01T00:00:00.000Z',
      updatedAt: '2026-08-01T00:00:00.000Z',
      dirty: false,
      encrypted: 'ct-conv',
    })

    await installAndSettle()
    const result = await connectBucket(CONFIG)

    expect(result.ok).toBe(true)
    expect(getMirrorStatus().backend).toBe('s3')
    expect(getMirrorStatus().connected).toBe(true)
    // On the real store, not through the module mock: without this the whole
    // `saveConnection` call can be deleted and every other assertion here
    // still holds — the bucket syncs for the session and is silently gone on
    // the next browser start.
    expect(await getMeta('connection')).toMatchObject({ kind: 's3' })
    // Provider recognition is a folder concept, and a stale badge from an
    // earlier folder connection would claim this bucket is Dropbox.
    expect(getMirrorStatus().provider).toBeUndefined()

    await vi.waitFor(() => expect(getMirrorStatus().phase).toBe('active'))
    expect(bucket.keys().some((key) => key.includes('/conversations/conv-1.age'))).toBe(true)
  })

  it('returns before the archive has been copied, not after', async () => {
    // The first pass is the whole archive in both directions — minutes of
    // uploads on a real account — and the wizard holds its Connect button in
    // "Connecting…" until this resolves. Awaiting the seed here made a
    // connection that had already succeeded look hung for over a minute, on
    // the way to a Done screen whose own copy says the copying happens behind
    // it ("Your history is being copied across now — it appears as it
    // arrives"). What must be finished when this returns is the CONNECTION:
    // probed, sealed, persisted, live.
    installFakeLocks()
    installSupportedEnvironment({})
    const bucket = installFakeBucket()

    await putConversationRecord({
      id: 'conv-1',
      createdAt: '2026-08-01T00:00:00.000Z',
      updatedAt: '2026-08-01T00:00:00.000Z',
      dirty: false,
      encrypted: 'ct-conv',
    })

    await installAndSettle()
    await connectBucket(CONFIG)

    expect(getMirrorStatus().phase).toBe('seeding')
    expect(bucket.keys().some((key) => key.includes('/conversations/conv-1.age'))).toBe(false)

    await vi.waitFor(() =>
      expect(bucket.keys().some((key) => key.includes('/conversations/conv-1.age'))).toBe(true),
    )
  })

  it('reports a skewed clock as the clock, not as rejected credentials', async () => {
    // SigV4 answers 403 for drift over 15 minutes, which is exactly what a
    // wrong key looks like. Folding the two together sends a user with a
    // correct key pair off to regenerate it.
    installFakeLocks()
    installSupportedEnvironment({})
    const bucket = installFakeBucket()
    bucket.failWith(403, 'RequestTimeTooSkewed')

    await installAndSettle()
    const result = await connectBucket(CONFIG)

    expect(result.kind).toBe('skew')
    expect(getMirrorStatus().pausedReason).toBe('clock-skew')
  })

  it('persists nothing when the bucket fails its probe', async () => {
    // Storing credentials that do not work would leave the next session
    // adopting a connection that can never sync, with no form on screen to
    // correct it — the user would have to disconnect something that never
    // connected.
    installFakeLocks()
    installSupportedEnvironment({})
    const bucket = installFakeBucket()
    bucket.blockCors()

    await installAndSettle()
    const result = await connectBucket(CONFIG)

    expect(result.ok).toBe(false)
    expect(result.kind).toBe('blocked')
    expect(await getMeta('connection')).toBeUndefined()
    expect(mirrorIsConnected()).toBe(false)
    // A failed attempt, so NOT connected — the control must not render bucket
    // furniture for a bucket it never reached.
    expect(getMirrorStatus().connected).toBe(false)
    expect(getMirrorStatus().pausedReason).toBe('bucket-blocked')
  })

  it('reconnects a bucket saved in a previous session', async () => {
    // Credentials do not lapse and there is no gesture to re-grant them, so
    // the whole value of persisting them is that a restart is invisible.
    installFakeLocks()
    installSupportedEnvironment({})
    installFakeBucket()

    await installAndSettle()
    await connectBucket(CONFIG)
    dropMirror()

    // Deliberately NOT injected through the `./bookkeeping` mock. Injecting it
    // is what made this test a decoy: `loadConnection` never had to read what
    // `connectBucket` wrote, so the two halves of the round trip were each
    // covered by a test the other one faked. The s3 arm can round-trip for
    // real — unlike a directory handle, whose methods `fake-indexeddb`'s
    // structured clone strips.
    resetMirrorStatus('connecting')
    installMirror(identityCodec(), identityCodec(), CRED, hooks)
    await vi.waitFor(() => expect(getMirrorStatus().phase).not.toBe('connecting'))

    expect(mirrorIsConnected()).toBe(true)
    expect(getMirrorStatus().backend).toBe('s3')
    expect(getMirrorStatus().connected).toBe(true)
  })

  it('stores the preset the user picked, and hands it back for another device', async () => {
    // The whole handoff hangs off this one argument, and dropping it is
    // invisible everywhere else: the bucket connects, syncs and restores
    // exactly the same. What breaks is the NEXT device — every connection
    // string this one emits carries `other`, whose region field is editable,
    // and a Filebase user "correcting" `auto` breaks every signature after.
    installFakeLocks()
    installSupportedEnvironment({})
    installFakeBucket()

    await installAndSettle()
    await connectBucket(CONFIG, 'garage')

    // On the real store, not through the module mock — the argument has to
    // survive as far as IndexedDB, not merely as far as `saveConnection`.
    expect(await getMeta('connection')).toMatchObject({ kind: 's3', providerId: 'garage' })
    expect(await exportBucketConnection()).toEqual({ config: CONFIG, providerId: 'garage' })
  })

  it('calls a bucket stored before the preset existed the generic one', async () => {
    // Read-tolerance, not a version bump: such a bucket works, and refusing to
    // export it would leave a user unable to set up a second device for a
    // reason they did nothing to cause.
    //
    // The stored row is written by hand rather than via `connectBucket(CONFIG)`,
    // and that is the whole point of the test. `connectBucket` has a default of
    // its own, so going through it writes `providerId: 'other'` into the record
    // and the READ-side `?? 'other'` is never reached — two defaults covering
    // one case, with the only one a pre-upgrade user actually has left
    // unprotected. This is that row: the field genuinely absent.
    installFakeLocks()
    installSupportedEnvironment({})
    installFakeBucket()

    await installAndSettle()
    await connectBucket(CONFIG, 'garage')
    const stored = await getMeta<{ kind: string; sealed: string }>('connection')
    await setMeta('connection', { kind: 's3', sealed: stored!.sealed })

    expect(await exportBucketConnection()).toEqual({ config: CONFIG, providerId: 'other' })
  })

  it('records the generic preset for a caller that names none', async () => {
    // The fact the test above reasons from — `connectBucket` has a default, so
    // going through it would mask the read-side fallback. That reasoning is
    // load-bearing and was itself unpinned, which is how a comment ends up
    // being the only thing asserting a value.
    installFakeLocks()
    installSupportedEnvironment({})
    installFakeBucket()

    await installAndSettle()
    await connectBucket(CONFIG)

    expect(await getMeta<{ providerId?: string }>('connection')).toMatchObject({
      providerId: 'other',
    })
  })

  it('has nothing to hand over when the target is a folder', async () => {
    // The affordance is hidden for a folder, but the export must refuse on its
    // own rather than trusting that — a folder has no configuration that could
    // be carried anywhere, and `stored.config` on the wrong arm is undefined.
    installFakeLocks()
    const fs = createFakeFs()
    installSupportedEnvironment({ picked: fs.root })

    await installAndSettle()
    await connectFolder()

    expect(await exportBucketConnection()).toBeNull()
  })

  it('has nothing to hand over with no engine installed', async () => {
    dropMirror()
    expect(await exportBucketConnection()).toBeNull()
  })

  it('adopts a bucket that is unreachable right now, AND recovers on its own', async () => {
    // Same argument as the unplugged drive, and the recovery is the half that
    // matters: asserting only that the bucket was adopted leaves `startTimers`
    // deletable, and a bucket that was briefly offline at startup then stays
    // paused until the user reloads the page.
    installFakeLocks()
    installSupportedEnvironment({})
    const bucket = installFakeBucket()
    bucket.blockCors()

    // Capture the repeating callback instead of waiting a real minute for it.
    // Restored before any `vi.waitFor`, which schedules timers of its own.
    const ticks: Array<() => void> = []
    const spy = vi.spyOn(globalThis, 'setInterval').mockImplementation(((fn: () => void) => {
      ticks.push(fn)
      return 0
    }) as unknown as typeof setInterval)

    storedConnection = { kind: 's3', config: CONFIG }
    resetMirrorStatus('connecting')
    installMirror(identityCodec(), identityCodec(), CRED, hooks)
    for (let i = 0; i < 200 && getMirrorStatus().phase === 'connecting'; i++) {
      await new Promise((resolve) => setTimeout(resolve, 5))
    }
    spy.mockRestore()

    expect(mirrorIsConnected()).toBe(true)
    expect(getMirrorStatus().pausedReason).toBe('bucket-blocked')

    bucket.allowCors()
    for (const tick of ticks) tick()
    await vi.waitFor(() => expect(getMirrorStatus().phase).toBe('active'))
    expect(getMirrorStatus().pausedReason).toBeUndefined()
  })

  it('reports nothing when the user disconnects mid-pass', async () => {
    // A pass spans many awaits and `disconnectMirror` nulls `state.backend`
    // synchronously, so re-reading it mid-pass threw a TypeError that `pause()`
    // dressed up as "Couldn't reach the folder (TypeError). Nothing was lost."
    // The user disconnected cleanly and was told their target was broken — and
    // the paused status landed AFTER the disconnect had reset the surface to
    // idle, re-pausing a mirror connected to nothing.
    installFakeLocks()
    installSupportedEnvironment({})
    const bucket = installFakeBucket()

    await installAndSettle()
    await connectBucket(CONFIG)
    await vi.waitFor(() => expect(getMirrorStatus().phase).toBe('active'))

    // Hold the next request open so the disconnect lands mid-pass.
    let release: () => void = () => {}
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    let holding = false
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      if (!holding) {
        holding = true
        await held
      }
      return bucket.fetch(url, init)
    })

    const pass = syncNow()
    await vi.waitFor(() => expect(holding).toBe(true))
    await disconnectMirror()
    release()
    await pass

    expect(getMirrorStatus().phase).toBe('idle')
    expect(getMirrorStatus().pausedReason).toBeUndefined()
    expect(getMirrorStatus().errorName).toBeUndefined()
  })

  it('reports nothing when a disconnected pass then fails outright', async () => {
    // The other half: the pass does not merely finish quietly, it throws —
    // which is the likelier outcome, since a disconnected target is often
    // disconnected because something about it broke. The catch has to ask the
    // same question the success path does, or the fault surfaces against a
    // mirror that is no longer connected to anything.
    installFakeLocks()
    installSupportedEnvironment({})
    const bucket = installFakeBucket()

    await installAndSettle()
    await connectBucket(CONFIG)
    await vi.waitFor(() => expect(getMirrorStatus().phase).toBe('active'))

    let release: () => void = () => {}
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    let seen = 0
    let holding = false
    // Deliberately NOT the first request. The first is `isReachable`, which
    // swallows its own failures and returns false — so a throw there lands in
    // the unreachable branch and never reaches the catch this test is about.
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      seen++
      if (seen === 3) {
        holding = true
        await held
        throw new TypeError('Failed to fetch')
      }
      return bucket.fetch(url, init)
    })

    const pass = syncNow()
    await vi.waitFor(() => expect(holding).toBe(true))
    await disconnectMirror()
    release()
    await pass

    expect(getMirrorStatus().phase).toBe('idle')
    expect(getMirrorStatus().pausedReason).toBeUndefined()
  })

  it('has nothing to reconnect for a bucket, and does not try', async () => {
    // `reconnectFolder` re-answers a permission prompt, which a bucket has no
    // analogue for. The UI hides the control, but the module must not depend on
    // the UI doing so — reaching `asMirrorDirectory(stored.handle)` on an s3
    // descriptor is a TypeError on `undefined`.
    installFakeLocks()
    installSupportedEnvironment({})
    installFakeBucket()

    await installAndSettle()
    await connectBucket(CONFIG)
    await vi.waitFor(() => expect(getMirrorStatus().phase).toBe('active'))

    await reconnectFolder()

    // Asserting the STATUS, not that the call resolved: `reconnectFolder`
    // swallows into `pause()`, so a null-deref would resolve cleanly and only
    // show up here, as a paused mirror.
    expect(getMirrorStatus().phase).toBe('active')
    expect(getMirrorStatus().pausedReason).toBeUndefined()
  })
})

describe('mirror/engine — what it carries beside the chats', () => {
  const stops: (() => void)[] = []
  const register = (
    sync: (files: CompanionFiles) => Promise<void>,
    changed = async () => false,
  ) => {
    const stop = setMirrorCompanion({ dir: 'extra', sync, changed })
    stops.push(stop)
    return stop
  }
  afterEach(() => {
    for (const stop of stops.splice(0)) stop()
    vi.restoreAllMocks()
  })
  async function connected() {
    installFakeLocks()
    const fs = createFakeFs('ZeroSignal')
    installSupportedEnvironment(fs.root)
    await installAndSettle()
    await connectFolder()
    expect(getMirrorStatus().phase).toBe('active')
    return fs
  }

  it('syncs it with the first pass, whichever was there first', async () => {
    const sync = vi.fn(async (files: CompanionFiles) => files.writeOwn('mine'))
    register(sync)
    const fs = await connected()
    expect(sync).toHaveBeenCalledTimes(1)
    const carried = () => fs.paths().filter((p) => p.endsWith('/extra/data.age'))
    await vi.waitFor(() => expect(carried()).toHaveLength(1))
    // It is no chat, and must not be counted as one.
    expect(getMirrorStatus().mirrored).toEqual({ conversations: 0, messages: 0 })

    const late = vi.fn(async () => {})
    register(late)
    await vi.waitFor(() => expect(late).toHaveBeenCalledTimes(1), { timeout: 3_000 })
  })

  it('syncs it after a change to it, and not after a chat’s', async () => {
    const sync = vi.fn(async () => {})
    register(sync)
    const fs = await connected()
    expect(sync).toHaveBeenCalledTimes(1)
    await putConversationRecord({
      id: 'conv-1',
      createdAt: '2026-08-01T00:00:00.000Z',
      updatedAt: '2026-08-01T00:00:00.000Z',
      dirty: false,
      encrypted: 'ct',
    })
    noteDirty('conv', 'conv-1')
    await vi.waitFor(
      () => expect(fs.paths().some((p) => p.endsWith('/conversations/conv-1.age'))).toBe(true),
      { timeout: 3_000 },
    )
    expect(sync).toHaveBeenCalledTimes(1)
    noteCompanionDirty()
    await vi.waitFor(() => expect(sync).toHaveBeenCalledTimes(2), { timeout: 3_000 })
  })

  // The chats have synced: a failure here must not say they haven't.
  it('keeps the chats’ sync up when it fails, and tries again', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const sync = vi.fn(async () => {
      throw new Error('/somewhere/secret-path')
    })
    register(sync)
    await connected()
    expect(getMirrorStatus().pausedReason).toBeUndefined()
    expect(JSON.stringify(warn.mock.calls)).not.toContain('secret-path')
    // The push after a chat turn, which has nothing else to do for it.
    noteDirty('conv', 'conv-1')
    await vi.waitFor(() => expect(sync).toHaveBeenCalledTimes(2), { timeout: 3_000 })
  })

  // Another device's names are only found by looking.
  it('syncs it whenever the user asks, with nothing here to send', async () => {
    const sync = vi.fn(async () => {})
    register(sync)
    await connected()
    await syncNow()
    expect(sync).toHaveBeenCalledTimes(2)
  })

  it('syncs it again for a change made while it ran', async () => {
    const sync = vi.fn(async () => {
      if (sync.mock.calls.length === 1) noteCompanionDirty()
    })
    register(sync)
    await connected()
    await vi.waitFor(() => expect(sync).toHaveBeenCalledTimes(2), { timeout: 3_000 })
  })

  it('leaves a deletion that is waiting to be carried as it is', async () => {
    register(async () => {})
    const fs = await connected()
    const there = () => fs.paths().some((p) => p.endsWith('/conversations/conv-3.age'))
    await putConversationRecord({
      id: 'conv-3',
      createdAt: '2026-08-01T00:00:00.000Z',
      updatedAt: '2026-08-01T00:00:00.000Z',
      dirty: false,
      encrypted: 'ct',
    })
    noteDirty('conv', 'conv-3')
    await vi.waitFor(() => expect(there()).toBe(true), { timeout: 3_000 })
    await journalDelete('conv', 'conv-3')
    noteCompanionDirty()
    await vi.waitFor(() => expect(there()).toBe(false), { timeout: 3_000 })
  })

  it('runs one at a time, whenever the one before it ends', async () => {
    let endFirst = () => {}
    register(() => new Promise<void>((resolve) => (endFirst = resolve)))
    await connected()
    const second = vi.fn(() => new Promise<void>(() => {}))
    register(second)
    await vi.waitFor(() => expect(second).toHaveBeenCalledTimes(1), { timeout: 3_000 })
    endFirst()
    await new Promise((resolve) => setTimeout(resolve, 0))
    await syncNow()
    expect(second).toHaveBeenCalledTimes(1)
  })

  // It asks the session worker, which can fail to answer.
  it('goes on syncing the chats while it hangs, and carries another in its place', async () => {
    const hung = vi.fn(() => new Promise<void>(() => {}))
    register(hung)
    const fs = await connected()
    expect(getMirrorStatus().phase).toBe('active')
    await putConversationRecord({
      id: 'conv-2',
      createdAt: '2026-08-01T00:00:00.000Z',
      updatedAt: '2026-08-01T00:00:00.000Z',
      dirty: false,
      encrypted: 'ct',
    })
    noteDirty('conv', 'conv-2')
    await vi.waitFor(
      () => expect(fs.paths().some((p) => p.endsWith('/conversations/conv-2.age'))).toBe(true),
      { timeout: 3_000 },
    )
    await syncNow()
    expect(hung).toHaveBeenCalledTimes(1)
    const next = vi.fn(async () => {})
    register(next)
    await vi.waitFor(() => expect(next).toHaveBeenCalled(), { timeout: 3_000 })
  })

  // A stalled drive or bucket, which the user then leaves for another.
  it('is carried to another folder while its sync to the last one hangs', async () => {
    const sync = vi.fn(async (files: CompanionFiles) => {
      if (sync.mock.calls.length === 1) await new Promise<void>(() => {})
      await files.writeOwn('mine')
    })
    register(sync)
    await connected()
    await disconnectMirror()
    const two = createFakeFs('Two')
    installSupportedEnvironment(two.root)
    await connectFolder()
    await vi.waitFor(() =>
      expect(two.paths().some((p) => p.endsWith('/extra/data.age'))).toBe(true),
    )
  })

  // The one under way can have read the other devices' files already.
  it('looks again after a sync the user asked for while one was under way', async () => {
    let endFirst = () => {}
    const sync = vi.fn(async () => {
      if (sync.mock.calls.length === 1) await new Promise<void>((resolve) => (endFirst = resolve))
    })
    register(sync)
    await connected()
    await syncNow()
    expect(sync).toHaveBeenCalledTimes(1)
    endFirst()
    noteDirty('conv', 'conv-1')
    await vi.waitFor(() => expect(sync).toHaveBeenCalledTimes(2), { timeout: 3_000 })
  })

  it('says nothing of one that a disconnect cut short', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    let write = () => {}
    register(async (files) => {
      await new Promise<void>((resolve) => (write = resolve))
      await files.writeOwn('late')
    })
    await connected()
    await disconnectMirror()
    write()
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(warn).not.toHaveBeenCalledWith(expect.stringContaining('companion'), expect.anything())
  })

  it.each<[string, (stop: () => void) => unknown]>([
    ['the folder is disconnected', () => disconnectMirror()],
    ['the session it was for has ended', (stop) => stop()],
    ['the mirror is gone', () => dropMirror()],
  ])('writes nothing once %s while it runs', async (_what, end) => {
    let write = () => {}
    const stop = register(async (files) => {
      await new Promise<void>((resolve) => (write = resolve))
      await files.writeOwn('late')
    })
    const fs = await connected()
    await end(stop)
    write()
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(fs.paths().some((p) => p.endsWith('/extra/data.age'))).toBe(false)
  })

  // Saved in a tab that doesn't hold the folder, it is no change to this one.
  it('asks on a timer tick whether another tab saved something for it', async () => {
    const ticks: (() => void)[] = []
    vi.spyOn(globalThis, 'setInterval').mockImplementation(((tick: () => void) => {
      ticks.push(tick)
      return 0
    }) as never)
    const sync = vi.fn(async () => {})
    const changed = vi.fn(async () => false)
    register(sync, changed)
    await connected()
    expect(sync).toHaveBeenCalledTimes(1)
    const tick = async (asked: number) => {
      ticks.at(-1)!()
      await vi.waitFor(() => expect(changed).toHaveBeenCalledTimes(asked))
    }
    await tick(1)
    expect(sync).toHaveBeenCalledTimes(1)
    await vi.waitFor(() => expect(getMirrorStatus().phase).toBe('active'))
    changed.mockResolvedValue(true)
    await new Promise((resolve) => setTimeout(resolve, 20))
    await tick(2)
    await vi.waitFor(() => expect(sync).toHaveBeenCalledTimes(2))
  })

  it('keeps the retry another folder is owed when a tick from before it resumes', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const ticks: (() => void)[] = []
    vi.spyOn(globalThis, 'setInterval').mockImplementation(((tick: () => void) => {
      ticks.push(tick)
      return 0
    }) as never)
    let answer = (_changed: boolean) => {}
    const changed = vi.fn(() => new Promise<boolean>((resolve) => (answer = resolve)))
    const sync = vi.fn(async () => {})
    register(sync, changed)
    await connected()
    // Past the push that registering it asked for, which would sync it anyway.
    await new Promise((resolve) => setTimeout(resolve, 900))
    ticks.at(-1)!()
    await vi.waitFor(() => expect(changed).toHaveBeenCalledTimes(1))
    await disconnectMirror()
    installSupportedEnvironment(createFakeFs('Two').root)
    sync.mockClear()
    sync.mockRejectedValueOnce(new Error('not ready'))
    await connectFolder()
    await vi.waitFor(() => expect(sync).toHaveBeenCalledTimes(1))
    answer(true)
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(sync).toHaveBeenCalledTimes(1)
    noteDirty('conv', 'conv-1')
    await vi.waitFor(() => expect(sync).toHaveBeenCalledTimes(2), { timeout: 3_000 })
  })

  it('leaves it out once it is stopped, and stops only the one it was given', async () => {
    const [first, second] = [vi.fn(async () => {}), vi.fn(async () => {})]
    const stopFirst = register(first)
    const stopSecond = register(second)
    stopFirst()
    await connected()
    expect(first).not.toHaveBeenCalled()
    expect(second).toHaveBeenCalledTimes(1)
    stopSecond()
    await syncNow()
    expect(second).toHaveBeenCalledTimes(1)
  })
})

describe('mirror/engine — capability gate', () => {
  it('does not stand down just because the folder picker is missing', () => {
    // Safari, Firefox, iOS and Chrome on Android have no File System Access
    // API, and reporting the whole mirror unsupported there is what used to
    // deny them the transport that DOES work in their browser. `idle` is the
    // honest state: nothing connected, both offers still on the table.
    vi.stubGlobal('window', {
      isSecureContext: true,
      addEventListener: () => {},
      removeEventListener: () => {},
    })
    installMirror(identityCodec(), identityCodec(), CRED, hooks)
    expect(getMirrorStatus().phase).not.toBe('unsupported')
    expect(mirrorIsConnected()).toBe(false)
  })

  it('does not stand down when the folder works and the bucket does not', () => {
    // The other half of the conjunction. Without this the guard can be
    // tightened to "the bucket is out" — which reads as obviously equivalent
    // and takes folder sync away from every desktop Chromium user the moment
    // anything about the bucket probe goes wrong.
    vi.stubGlobal('window', {
      isSecureContext: true,
      showDirectoryPicker: () => Promise.resolve({}),
      addEventListener: () => {},
      removeEventListener: () => {},
    })
    vi.stubGlobal(
      'FileSystemFileHandle',
      class {
        createWritable() {}
      },
    )
    vi.stubGlobal('DOMParser', undefined)
    installMirror(identityCodec(), identityCodec(), CRED, hooks)
    expect(getMirrorStatus().phase).not.toBe('unsupported')
  })

  it('reports unsupported where neither transport can run', () => {
    // A server render or a worker: no window, so no picker and no `fetch`
    // that could reach a bucket either.
    vi.stubGlobal('window', undefined)
    installMirror(identityCodec(), identityCodec(), CRED, hooks)
    expect(getMirrorStatus().phase).toBe('unsupported')
    expect(getMirrorStatus().unsupportedReason).toBe('no-window')
    expect(mirrorIsConnected()).toBe(false)
  })
})
