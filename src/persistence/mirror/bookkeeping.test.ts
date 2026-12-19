import 'fake-indexeddb/auto'

import { beforeEach, describe, expect, it, vi } from 'vitest'

import {
  MirrorNotReadyError,
  allPushedRecordIds,
  allTombstones,
  clearConnection,
  deleteMirrorDb,
  deletePushState,
  enqueueTombstone,
  getDeviceId,
  getFolderIndex,
  getHlc,
  getMeta,
  getPushState,
  getSeq,
  getTargetName,
  loadConnection,
  markTombstoneFlushed,
  pendingTombstones,
  putFolderIndexEntry,
  putPushState,
  resetFolderState,
  recordTombstoneFailure,
  saveConnection,
  setActiveMirrorCredential,
  setHlc,
  setMeta,
  setSeq,
} from './bookkeeping'
import { base64 } from '@scure/base'

import type { EncryptionCodec } from '../codec'

/**
 * Stands in for a `FileSystemDirectoryHandle`. Nothing under test inspects it —
 * it only has to survive IndexedDB's structured clone, which a plain object
 * does and a real handle also does (that being the whole reason the connection
 * can be persisted at all).
 */
const FAKE_HANDLE = { name: 'Dropbox' } as unknown as FileSystemDirectoryHandle

/**
 * A codec that actually binds its AAD, unlike `identityCodec`.
 *
 * `identityCodec` is base64 and ignores the AAD argument entirely, so every
 * assertion about sealing would pass against a call site that sealed under the
 * wrong AAD, or under none. This one refuses, which is the only way the
 * "sealed under its OWN AAD" claim is worth making.
 */
function aadCodec(key = 'k'): EncryptionCodec {
  const tag = (aad: Uint8Array) => `${key}|${new TextDecoder().decode(aad)}`
  return {
    encrypt: async (plaintext, aad) => new TextEncoder().encode(`${tag(aad)}::${btoa(plaintext)}`),
    decrypt: async (rawCiphertext, aad) => {
      // Tolerates both at-rest shapes, like the real codec: bytes are this
      // double's wire form in UTF-8, and a legacy string is that in base64.
      const ciphertext = new TextDecoder().decode(
        typeof rawCiphertext === 'string' ? base64.decode(rawCiphertext) : rawCiphertext,
      )
      const prefix = `${tag(aad)}::`
      if (!ciphertext.startsWith(prefix)) throw new Error('aad mismatch')
      return atob(ciphertext.slice(prefix.length))
    },
  }
}

const S3_CONFIG = {
  endpoint: 'https://s3.example.com',
  region: 'us-east-1',
  bucket: 'zs-chats',
  accessKeyId: 'AKIAEXAMPLE',
  secretAccessKey: 'super-secret-value',
  forcePathStyle: true,
}

const CRED = 'test-credential'
const OTHER_CRED = 'other-credential'

beforeEach(async () => {
  setActiveMirrorCredential(CRED)
  await deleteMirrorDb(CRED)
  await deleteMirrorDb(OTHER_CRED)
})

describe('mirror/bookkeeping — credential scoping', () => {
  it('refuses to open without an active credential', async () => {
    // The chat DB rejects the same way. A stale or absent profile pointer is
    // exactly how records land in the wrong profile's database.
    setActiveMirrorCredential(null)
    await expect(getSeq()).rejects.toBeInstanceOf(MirrorNotReadyError)
  })

  it('keeps each profile’s bookkeeping separate', async () => {
    await setSeq(7)
    setActiveMirrorCredential(OTHER_CRED)
    // An account move derives different keys and cannot read the other
    // profile's folder, so B must start with nothing rather than inherit a
    // handle it could never decrypt through.
    expect(await getSeq()).toBe(0)
    expect(await loadConnection(aadCodec())).toBeNull()

    setActiveMirrorCredential(CRED)
    expect(await getSeq()).toBe(7)
  })
})

describe('mirror/bookkeeping — device identity', () => {
  it('mints a device id once and reuses it', async () => {
    const first = await getDeviceId()
    expect(first).toMatch(/^[0-9a-f]{32}$/)
    expect(await getDeviceId()).toBe(first)
  })

  it('mints a different id per profile, so it cannot correlate accounts', async () => {
    const mine = await getDeviceId()
    setActiveMirrorCredential(OTHER_CRED)
    expect(await getDeviceId()).not.toBe(mine)
  })
})

describe('mirror/bookkeeping — push ledger', () => {
  const state = {
    recordId: 'conv-1',
    kind: 'conv' as const,
    stamps: { title: 'a', pinnedAt: 'a', systemPrompt: 'a', body: 'a' },
    pushedFingerprint: 'fp-1',
  }

  it('round-trips a push state', async () => {
    await putPushState(state)
    expect(await getPushState('conv-1')).toEqual(state)
  })

  it('exposes the pushed id set for the cheap key diff', async () => {
    // Tier 2 of push: any id in IndexedDB but absent here is new from SOME
    // write path — including ones that bypass the persistence listeners.
    await putPushState(state)
    await putPushState({ ...state, recordId: 'msg-1', kind: 'msg' })
    expect(await allPushedRecordIds()).toEqual(new Set(['conv-1', 'msg-1']))
  })

  it('forgets a record on request', async () => {
    await putPushState(state)
    await deletePushState('conv-1')
    expect(await getPushState('conv-1')).toBeUndefined()
  })
})

describe('mirror/bookkeeping — folder index', () => {
  it('caches a scanned file by path with its revision', async () => {
    await putFolderIndexEntry({
      path: 'zs-chats/devices/aaa/conversations/conv-1.age',
      deviceId: 'aaa',
      kind: 'conv',
      recordId: 'conv-1',
      revision: '120:5',
      state: 'ok',
      stamps: { title: 's', pinnedAt: 's', systemPrompt: 's', body: 's' },
    })
    const index = await getFolderIndex()
    expect(index).toHaveLength(1)
    expect(index[0].recordId).toBe('conv-1')
  })

  it('remembers unreadable and unknown-version files so they are not retried blindly', async () => {
    // An unreadable file is usually a half-replicated one; caching it against
    // its revision is what makes it heal itself when the sync client finishes,
    // without re-reading it on every poll.
    await putFolderIndexEntry({
      path: 'a.age',
      deviceId: 'aaa',
      kind: 'conv',
      recordId: 'x',
      revision: '1:1',
      state: 'unreadable',
    })
    await putFolderIndexEntry({
      path: 'b.age',
      deviceId: 'aaa',
      kind: 'conv',
      recordId: 'y',
      revision: '1:1',
      state: 'unknown',
    })
    const states = (await getFolderIndex()).map((e) => e.state).sort()
    expect(states).toEqual(['unknown', 'unreadable'])
  })
})

describe('mirror/bookkeeping — tombstone outbox', () => {
  const tomb = {
    kind: 'conv' as const,
    id: 'conv-9',
    at: '2026-08-21T00:00:00.000Z',
    stamp: 's',
    flushed: false,
    attempts: 0,
  }

  it('queues a deletion and reports it pending until flushed', async () => {
    await enqueueTombstone(tomb)
    const pending = await pendingTombstones()
    expect(pending).toHaveLength(1)

    await markTombstoneFlushed(pending[0].seq!)
    expect(await pendingTombstones()).toHaveLength(0)
  })

  it('keeps a failed flush pending and counts the attempt', async () => {
    // The journal is the ONLY source of tombstones — the reconciler is
    // forbidden from inferring deletion from absence — so a failed flush must
    // stay queued rather than being dropped.
    await enqueueTombstone(tomb)
    const [queued] = await pendingTombstones()

    await recordTombstoneFailure(queued.seq!, 'folder offline')

    const [retried] = await pendingTombstones()
    expect(retried.attempts).toBe(1)
    expect(retried.lastError).toBe('folder offline')
  })

  it('survives being queued for a record that still exists locally', async () => {
    // Journal-before-delete is the safe asymmetry: a crash in between leaves
    // a tombstone for a record that is still present, and the next pass
    // deletes it locally too.
    await enqueueTombstone(tomb)
    await enqueueTombstone({ ...tomb, id: 'conv-10' })
    expect((await pendingTombstones()).map((t) => t.id).sort()).toEqual(['conv-10', 'conv-9'])
  })
})

describe('mirror/bookkeeping — clock persistence', () => {
  it('round-trips the hybrid logical clock', async () => {
    expect(await getHlc()).toEqual({ ms: 0, counter: 0 })
    await setHlc({ ms: 1234, counter: 5 })
    expect(await getHlc()).toEqual({ ms: 1234, counter: 5 })
  })
})

describe('mirror/bookkeeping — the connection descriptor', () => {
  it('round-trips a saved connection', async () => {
    // Without this the folder is forgotten on browser restart, and the whole
    // reason the handle is persisted at all disappears — silently, because
    // connecting still appears to work for the rest of the session.
    await saveConnection({ kind: 'fs-access', handle: FAKE_HANDLE }, 'Dropbox', aadCodec())
    expect(await loadConnection(aadCodec())).toEqual({ kind: 'fs-access', handle: FAKE_HANDLE })
    expect(await getTargetName()).toBe('Dropbox')
  })

  it('adopts a connection saved before the descriptor existed', async () => {
    // Read-tolerance for the pre-port shape, which stored the bare handle under
    // its own key. Without it, every profile that had already connected a
    // folder is silently disconnected by the upgrade.
    await setMeta('directoryHandle', FAKE_HANDLE)
    expect(await loadConnection(aadCodec())).toEqual({ kind: 'fs-access', handle: FAKE_HANDLE })
  })

  it('reports a malformed descriptor as no connection, not as a broken one', async () => {
    // Reaching `new FsAccessBackend(undefined)` turns a recoverable
    // "not connected" into a TypeError at first use.
    await setMeta('connection', { kind: 'fs-access' })
    expect(await loadConnection(aadCodec())).toBeNull()
  })

  it('round-trips a bucket connection through the codec', async () => {
    await saveConnection({ kind: 's3', config: S3_CONFIG }, 'zs-chats', aadCodec())
    expect(await loadConnection(aadCodec())).toEqual({ kind: 's3', config: S3_CONFIG })
    expect(await getTargetName()).toBe('zs-chats')
  })

  it('remembers which preset the bucket was set up on', async () => {
    // Carried so a connection string handed to another device arrives on the
    // right preset. More than cosmetic for a vendor with one signing region:
    // landing on `other` leaves the region field editable, and a user
    // "correcting" Filebase's `auto` breaks every signature they make after.
    await saveConnection(
      { kind: 's3', config: S3_CONFIG, providerId: 'garage' },
      'zs-chats',
      aadCodec(),
    )
    const loaded = await loadConnection(aadCodec())
    expect(loaded?.kind === 's3' && loaded.providerId).toBe('garage')
  })

  it('keeps the preset OUTSIDE the seal, and the credentials inside it', async () => {
    // A vendor name is not a credential, and sealing it would mean a profile
    // that can no longer derive its codec also loses the ability to say what it
    // was connected to.
    //
    // The inside half is asserted by DECRYPTING, not by searching the
    // ciphertext for the string — the sealed blob is base64, so a
    // `not.toContain` on it can never fail whatever is inside.
    await saveConnection(
      { kind: 's3', config: S3_CONFIG, providerId: 'garage' },
      'zs-chats',
      aadCodec(),
    )
    const stored = await getMeta<{ sealed: string; providerId?: string }>('connection')
    expect(stored?.providerId).toBe('garage')

    const aad = new TextEncoder().encode('mirror:connection')
    const inside = JSON.parse(await aadCodec().decrypt(stored?.sealed ?? '', aad))
    expect(inside).toEqual(S3_CONFIG)
    expect(inside).not.toHaveProperty('providerId')
  })

  it('reads a bucket saved before the preset was recorded', async () => {
    // Read-tolerance rather than a version bump: a stored connection with no
    // preset is a working bucket, and refusing it would disconnect a user who
    // did nothing.
    await saveConnection({ kind: 's3', config: S3_CONFIG }, 'zs-chats', aadCodec())
    const loaded = await loadConnection(aadCodec())
    expect(loaded?.kind).toBe('s3')
    expect(loaded?.kind === 's3' && loaded.providerId).toBeUndefined()
  })

  it('never writes the secret key in the clear', async () => {
    // This file's header asserts the mirror DB holds only ids, stamps and
    // opaque revision tokens. An access key is a bearer credential, so the
    // bucket arm has to be sealed before it is stored — and the assertion has
    // to be on the STORED BYTES, because a round-trip test passes just as
    // happily against a descriptor written in plaintext.
    await saveConnection({ kind: 's3', config: S3_CONFIG }, 'zs-chats', aadCodec())
    const raw = JSON.stringify(await getMeta('connection'))
    expect(raw).not.toContain(S3_CONFIG.secretAccessKey)
    expect(raw).not.toContain(S3_CONFIG.accessKeyId)
    // NOT asserted: the bucket name. `saveConnection` writes `bucket/prefix` to
    // the target-name key in the clear — the sibling test above reads it back —
    // and claiming otherwise here would assert a confidentiality this module
    // does not provide. A bucket name is not a bearer credential.
  })

  it('seals under the literal AAD, which is what stored blobs are bound to', async () => {
    // Asserting only that a DIFFERENT AAD fails is satisfied by every value
    // including the empty one — self-referential, since `saveConnection` and
    // `loadConnection` agree on whatever the function returns. Pinning the
    // literal from outside is what makes this mean anything, and it is
    // load-bearing in a second way: changing that string orphans every stored
    // bucket connection, and each affected user is told "no connection" with
    // their access key unrecoverable.
    const aad = new TextEncoder().encode('mirror:connection')
    await saveConnection({ kind: 's3', config: S3_CONFIG }, 'zs-chats', aadCodec())
    const sealed = (await getMeta<{ sealed: string }>('connection'))?.sealed ?? ''

    expect(JSON.parse(await aadCodec().decrypt(sealed, aad))).toEqual(S3_CONFIG)
    // ...and it does not open under a slot it was not sealed for.
    await expect(aadCodec().decrypt(sealed, new TextEncoder().encode('conv:x'))).rejects.toThrow()
  })

  it('reports a connection this profile cannot open as no connection', async () => {
    // A profile that cannot re-derive the key has lost the credentials, and
    // there is no recovery but re-entering them. Throwing here would instead
    // take down the whole install path on a profile the user can still use.
    await saveConnection({ kind: 's3', config: S3_CONFIG }, 'zs-chats', aadCodec('one'))
    expect(await loadConnection(aadCodec('two'))).toBeNull()
  })

  it('clearConnection wipes the legacy key too, or disconnect does not stick', async () => {
    // The sibling test below asserts `loadConnection()` is null after
    // `clearConnection()`, but it never saves a connection first — so it passes
    // whether or not either key is wiped. This one actually drives it: a
    // pre-port profile that clicks Disconnect must not have its folder
    // resurrected by the legacy fallback on the next load.
    await setMeta('directoryHandle', FAKE_HANDLE)
    await clearConnection()
    expect(await loadConnection(aadCodec())).toBeNull()
  })

  it('clearConnection drops a descriptor-shaped connection', async () => {
    await saveConnection({ kind: 'fs-access', handle: FAKE_HANDLE }, 'Dropbox', aadCodec())
    await clearConnection()
    expect(await loadConnection(aadCodec())).toBeNull()
  })

  it('clearConnection drops a sealed bucket connection', async () => {
    // Disconnecting has to take the credentials with it. Leaving the sealed
    // blob behind would have the next install silently reconnect to a bucket
    // the user explicitly stopped syncing to.
    await saveConnection({ kind: 's3', config: S3_CONFIG }, 'zs-chats', aadCodec())
    await clearConnection()
    expect(await loadConnection(aadCodec())).toBeNull()
  })
})

describe('mirror/bookkeeping — disconnecting', () => {
  it('drops the connection without touching the ledger', async () => {
    // "Stop syncing here" is not "delete my chats" — the folder's files are
    // never touched, and the ledger stays so a reconnect does not re-push
    // everything from scratch.
    await putPushState({
      recordId: 'conv-1',
      kind: 'conv',
      stamps: { title: 'a', pinnedAt: 'a', systemPrompt: 'a', body: 'a' },
      pushedFingerprint: 'fp',
    })
    await clearConnection()

    expect(await loadConnection(aadCodec())).toBeNull()
    expect(await getTargetName()).toBeNull()
    expect(await getPushState('conv-1')).toBeDefined()
  })

  it('resetFolderState drops every tombstone, flushed or not', async () => {
    // A tombstone describes a TREE, not this device. Carried into a different
    // one it suppresses that record there permanently and unconditionally —
    // `resolveConversation` answers `deleted` before it looks at a single
    // candidate — and because `runPass` pushes before it pulls, the retirement
    // sweep then deletes the files the push just wrote back out of the new
    // target. Copy everything in, wipe it, one pass, no error.
    //
    // Unflushed rows go too, deliberately. That trades a resurrection (a chat
    // deleted while disconnected comes back if the newly adopted tree holds it)
    // for target switching that cannot destroy data — the asymmetry being that
    // a resurrected chat can simply be deleted again.
    const base = { kind: 'conv' as const, at: '2026-08-22T00:00:00.000Z', attempts: 0 }
    await enqueueTombstone({ ...base, id: 'gone-everywhere', stamp: 's1', flushed: true })
    await enqueueTombstone({ ...base, id: 'gone-nowhere-yet', stamp: 's2', flushed: false })

    await resetFolderState()

    expect(await allTombstones()).toEqual([])
  })

  it('resetFolderState still forgets the ledger and the scan cache', async () => {
    // The original job, asserted alongside the tombstone rule so neither can be
    // broken while fixing the other: a ledger carried to a different tree makes
    // push skip every record as already-published, and the new tree receives a
    // manifest and nothing else.
    await putPushState({
      recordId: 'conv-1',
      kind: 'conv',
      stamps: { title: 'a', pinnedAt: 'a', systemPrompt: 'a', body: 'a' },
      pushedFingerprint: 'fp',
    })
    await setSeq(9)

    await resetFolderState()

    expect(await getPushState('conv-1')).toBeUndefined()
    expect(await getSeq()).toBe(0)
  })

  it('deleteMirrorDb removes the profile’s bookkeeping entirely', async () => {
    await setSeq(3)
    await deleteMirrorDb(CRED)
    expect(await getSeq()).toBe(0)
  })
})

// This is the site the first decrypt-site inventory missed, because the field
// is named `sealed`
// rather than `encrypted`. Losing it is not a re-derivable inconvenience: the
// access key is unrecoverable, and `loadConnection` reports the failure as
// "no connection" rather than as an error.
describe('sealed bucket credential — byte-shaped read tolerance', () => {
  it('opens a connection whose sealed value is byte-shaped', async () => {
    await saveConnection(
      { kind: 's3', config: S3_CONFIG, providerId: 'garage' },
      'zs-chats',
      aadCodec(),
    )
    const stored = (await getMeta<{ kind: string; sealed: string; providerId?: string }>(
      'connection',
    ))!
    // The same ciphertext left byte-shaped — the read-side belt.
    await setMeta('connection', {
      ...stored,
      sealed: base64.decode(stored.sealed),
    })

    const loaded = await loadConnection(aadCodec())
    expect(loaded?.kind).toBe('s3')
    expect(loaded?.kind === 's3' && loaded.config).toEqual(S3_CONFIG)
    expect(loaded?.kind === 's3' && loaded.providerId).toBe('garage')
  })

  it('still fails closed on a byte-shaped value sealed under another key', async () => {
    await saveConnection({ kind: 's3', config: S3_CONFIG }, 'zs-chats', aadCodec('k1'))
    const stored = (await getMeta<{ kind: string; sealed: string }>('connection'))!
    await setMeta('connection', { ...stored, sealed: base64.decode(stored.sealed) })
    expect(await loadConnection(aadCodec('k2'))).toBeNull()
  })

  // The codec returns bytes; the sealed credential is one of the formats held
  // fixed at base64, so `saveConnection` encodes and what is STORED is the
  // string a string-era build wrote — byte-identical, since base64 is canonical.
  // Both meta writes are awaited: a failing root-name write must reject the
  // call rather than leave a connection whose name is missing.
  it('rejects when the root-name write fails', async () => {
    const put = IDBObjectStore.prototype.put
    const spy = vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (
      this: IDBObjectStore,
      value: unknown,
      key?: IDBValidKey,
    ) {
      if (key === 'rootName') throw new Error('put failed')
      return put.call(this, value, key)
    })
    try {
      await expect(
        saveConnection({ kind: 's3', config: S3_CONFIG }, 'zs-chats', aadCodec()),
      ).rejects.toThrow('put failed')
    } finally {
      spy.mockRestore()
    }
    // Connection first, then name: the partial state after that failure is a
    // connection with no display name, never a name pointing at nothing.
    expect(await loadConnection(aadCodec())).toEqual({ kind: 's3', config: S3_CONFIG })
    expect(await getTargetName()).toBeNull()
  })

  // An empty seal is "no bucket connection", not a bucket whose seal fails:
  // it falls through to the pre-port raw-handle key like any absent row.
  it('treats an empty sealed value as no connection and falls through to the legacy handle', async () => {
    await setMeta('connection', { kind: 's3', sealed: '' })
    await setMeta('directoryHandle', FAKE_HANDLE)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const decrypt = vi.fn(aadCodec().decrypt)
    try {
      expect(await loadConnection({ ...aadCodec(), decrypt })).toEqual({
        kind: 'fs-access',
        handle: FAKE_HANDLE,
      })
      expect(decrypt).not.toHaveBeenCalled()
      expect(warn).not.toHaveBeenCalled()
    } finally {
      warn.mockRestore()
    }
  })

  it('overwrites the target name even with an empty one', async () => {
    await saveConnection({ kind: 'fs-access', handle: FAKE_HANDLE }, 'old', aadCodec())
    await saveConnection({ kind: 'fs-access', handle: FAKE_HANDLE }, '', aadCodec())
    expect(await getTargetName()).toBe('')
  })

  it('writes nothing when the codec refuses to seal', async () => {
    const refusing = { ...aadCodec(), encrypt: async () => Promise.reject(new Error('no seal')) }
    await expect(
      saveConnection({ kind: 's3', config: S3_CONFIG }, 'zs-chats', refusing),
    ).rejects.toThrow('no seal')
    expect(await getMeta('connection')).toBeUndefined()
    expect(await getTargetName()).toBeNull()
  })

  it('seals exactly the bytes of a view the codec hands back', async () => {
    const inner = aadCodec()
    const viewCodec: EncryptionCodec = {
      encrypt: async (p, aad) => {
        const ct = await inner.encrypt(p, aad)
        const padded = new Uint8Array(ct.length + 8).fill(0xee)
        padded.set(ct, 4)
        return padded.subarray(4, 4 + ct.length)
      },
      decrypt: inner.decrypt,
    }
    await saveConnection({ kind: 's3', config: S3_CONFIG }, 'zs-chats', viewCodec)
    expect(await loadConnection(inner)).toEqual({ kind: 's3', config: S3_CONFIG })
  })

  it('still writes a string, and the string a string-era build wrote', async () => {
    await saveConnection({ kind: 's3', config: S3_CONFIG }, 'zs-chats', aadCodec())
    const stored = await getMeta<{ sealed: unknown }>('connection')
    expect(typeof stored?.sealed).toBe('string')
    const aad = new TextEncoder().encode('mirror:connection')
    expect(stored?.sealed).toBe(
      base64.encode(await aadCodec().encrypt(JSON.stringify(S3_CONFIG), aad)),
    )
  })
})
