import { beforeEach, describe, expect, it } from 'vitest'

import {
  asMirrorDirectory,
  FsAccessBackend,
  listEntryNames,
  queryPermission,
  requestPermission,
  revisionOf,
  type MirrorDirectoryHandle,
} from './fs-access'
import { MirrorIOError, type MirrorErrorKind } from '../backend'
import { createFakeFs, type FakeFs } from '../test-helpers'

let fs: FakeFs
let backend: FsAccessBackend

beforeEach(() => {
  fs = createFakeFs()
  backend = new FsAccessBackend(fs.root)
})

async function kindOf(fn: () => Promise<unknown>): Promise<MirrorErrorKind | 'no-throw'> {
  try {
    await fn()
    return 'no-throw'
  } catch (err) {
    if (err instanceof MirrorIOError) return err.kind
    throw err
  }
}

describe('mirror/fs-access — reading and writing', () => {
  it('writes a file, creating its directories', async () => {
    await backend.writeTextFile(['a', 'b', 'c.age'], 'hello')
    expect(fs.read('a/b/c.age')).toBe('hello')
  })

  it('round-trips through the handle API', async () => {
    await backend.writeTextFile(['a', 'c.age'], 'hello')
    expect(await backend.readTextFile(['a', 'c.age'])).toBe('hello')
  })

  it('round-trips bytes without going through text', async () => {
    // Sealed records are AGE ciphertext, which is binary. Base64-ing it into
    // the file would inflate every record by a third for no benefit, so the
    // binary pair is what push and pull actually use.
    const bytes = new Uint8Array([0, 1, 2, 250, 255])
    await backend.writeBinaryFile(['a', 'c.age'], bytes)
    expect(await backend.readBinaryFile(['a', 'c.age'])).toEqual(bytes)
  })

  it('returns null for a missing file rather than throwing', async () => {
    expect(await backend.readTextFile(['nope', 'missing.age'])).toBeNull()
    expect(await backend.readBinaryFile(['nope', 'missing.age'])).toBeNull()
  })

  it('treats removing a missing file as success, since the goal is absence', async () => {
    await expect(backend.removeFile(['nope', 'missing.age'])).resolves.toBeUndefined()
  })

  it('removes a file that exists', async () => {
    await backend.writeTextFile(['a', 'c.age'], 'hello')
    await backend.removeFile(['a', 'c.age'])
    expect(fs.has('a/c.age')).toBe(false)
  })

  it('leaves the previous contents intact when a write fails mid-stream', async () => {
    // `close()` is what commits, so a throw before it must not be observable.
    await backend.writeTextFile(['a', 'c.age'], 'original')
    fs.failNextWrite('a/c.age')
    await expect(backend.writeTextFile(['a', 'c.age'], 'replacement')).rejects.toThrow()
    expect(fs.read('a/c.age')).toBe('original')
  })
})

describe('mirror/fs-access — directories', () => {
  it('creates intermediate directories on write, idempotently', async () => {
    await backend.writeTextFile(['x', 'y', '1.age'], 'a')
    await backend.writeTextFile(['x', 'y', '2.age'], 'b')
    expect(fs.dirs()).toContain('x/y')
    expect(fs.paths()).toEqual(['x/y/1.age', 'x/y/2.age'])
  })

  it('lists immediate subdirectories, which is how peer devices are found', async () => {
    await backend.writeTextFile(['devices', 'aaa', 'head.age'], '1')
    await backend.writeTextFile(['devices', 'bbb', 'head.age'], '1')
    expect((await backend.listSubdirectories(['devices'])).sort()).toEqual(['aaa', 'bbb'])
  })

  it('reports a missing directory as empty rather than throwing', async () => {
    expect(await backend.listSubdirectories(['absent'])).toEqual([])
  })

  it('lists entry names for marker probing', async () => {
    fs.write('.dropbox', '')
    fs.write('notes.txt', '')
    expect((await listEntryNames(fs.root)).sort()).toEqual(['.dropbox', 'notes.txt'])
  })

  it('removes an emptied directory but leaves a populated one alone', async () => {
    // Cosmetic, but the folder is something the user opens in Finder, where a
    // scatter of empty `messages/xx/` directories reads as a delete that did
    // not work.
    await backend.writeTextFile(['m', 'ab', '1.age'], 'a')
    expect(await backend.removeDirIfEmpty(['m', 'ab'])).toBe(false)
    await backend.removeFile(['m', 'ab', '1.age'])
    expect(await backend.removeDirIfEmpty(['m', 'ab'])).toBe(true)
    expect(fs.dirs()).not.toContain('m/ab')
  })
})

describe('mirror/fs-access — walking', () => {
  it('enumerates nested files with a revision token', async () => {
    await backend.writeTextFile(['root', 'a', '1.age'], 'one')
    await backend.writeTextFile(['root', 'b', 'c', '2.age'], 'twotwo')

    const found = await backend.walkFiles(['root'])
    const byPath = Object.fromEntries(found.map((f) => [f.segments.join('/'), f]))

    expect(Object.keys(byPath).sort()).toEqual(['root/a/1.age', 'root/b/c/2.age'])
    // The revision is what lets a scan skip files it has already read —
    // reopening every record each poll would be pathological once pasted
    // images ride inline in message blobs.
    expect(byPath['root/a/1.age'].revision).toBeTruthy()
    expect(byPath['root/a/1.age'].revision).not.toBe(byPath['root/b/c/2.age'].revision)
  })

  it('returns nothing for a missing root instead of throwing', async () => {
    expect(await backend.walkFiles(['absent'])).toEqual([])
  })

  it('tolerates a file that vanishes between the listing and the stat', async () => {
    // The sync client moving a file into place mid-walk. Letting this throw
    // would abort the whole pull pass and pause the mirror, which is the
    // opposite of "the next pass will see it".
    await backend.writeTextFile(['root', '1.age'], 'one')
    await backend.writeTextFile(['root', '2.age'], 'two')
    fs.vanishNextStat('root/1.age')

    const found = await backend.walkFiles(['root'])
    expect(found.map((f) => f.segments.join('/'))).toEqual(['root/2.age'])
  })

  it('moves the revision when the mtime moves', async () => {
    await backend.writeTextFile(['root', '1.age'], 'one')
    const before = (await backend.walkFiles(['root']))[0].revision
    fs.touch('root/1.age')
    expect((await backend.walkFiles(['root']))[0].revision).not.toBe(before)
  })

  it('encodes (size, mtime) injectively — the separator is not formatting', () => {
    // Both a bare concatenation and a sum agree with the correct encoding on
    // every input that varies only ONE component, which is all the tests above
    // do. They collide for real: a file rewritten a millisecond later and one
    // byte shorter yields an identical token. The scan cache is invalidated
    // only by a token change, so that is not a stale read that heals next
    // pass — the peer's edit is dropped permanently.
    expect(revisionOf(12, 345)).not.toBe(revisionOf(1, 2345)) // bare concat collides
    expect(revisionOf(100, 200)).not.toBe(revisionOf(99, 201)) // sum collides
  })

  it('moves the revision when the bytes change but the mtime does not', async () => {
    // What an rsync-style sync client does when it replicates a change. A
    // freshness check on the mtime alone never notices these, so the record
    // would be cached as already-parsed and the peer's edit silently dropped.
    await backend.writeTextFile(['root', '1.age'], 'one')
    const before = (await backend.walkFiles(['root']))[0].revision
    fs.writeKeepingMtime('root/1.age', 'a much longer body')
    expect((await backend.walkFiles(['root']))[0].revision).not.toBe(before)
  })
})

describe('mirror/fs-access — permissions', () => {
  it('reports the current permission state', async () => {
    expect(await queryPermission(fs.root)).toBe('granted')
    fs.setPermission('prompt')
    expect(await queryPermission(fs.root)).toBe('prompt')
  })

  it('surfaces a lapsed permission as denied rather than silence', async () => {
    // After a browser restart a persisted handle typically comes back in
    // `prompt`, and only a user gesture can restore it — so this must be
    // visible to the caller, never retried quietly.
    fs.setPermission('prompt')
    expect(await kindOf(() => backend.writeTextFile(['a', 'c.age'], 'x'))).toBe('denied')
  })

  it('recovers after a re-grant', async () => {
    fs.setPermission('prompt')
    expect(await requestPermission(fs.root)).toBe('granted')
    await backend.writeTextFile(['a', 'c.age'], 'x')
    expect(fs.read('a/c.age')).toBe('x')
  })

  it('stays denied when the user has refused outright', async () => {
    fs.setPermission('denied')
    expect(await backend.reconnect()).toBe(false)
  })

  it('reconnect reports success once the grant is restored', async () => {
    fs.setPermission('prompt')
    expect(await backend.reconnect()).toBe(true)
  })
})

describe('mirror/fs-access — reachability', () => {
  it('distinguishes an unreachable folder from an empty one', async () => {
    // The read helpers fold "missing" into null, so an unplugged drive reads
    // exactly like an empty folder. Nothing here deletes on absence, so that
    // cannot lose data — but without an explicit probe the mirror would
    // report "up to date" while syncing against a folder that is not there.
    await backend.writeTextFile(['a', 'c.age'], 'x')
    expect(await backend.isReachable()).toBe(true)

    fs.unmount()

    expect(await backend.isReachable()).toBe(false)
    expect(await backend.readTextFile(['a', 'c.age'])).toBeNull()
    expect(await backend.walkFiles(['a'])).toEqual([])
  })

  it('reports a lapsed permission as unreachable, not as an empty folder', async () => {
    await backend.writeTextFile(['a', 'c.age'], 'x')
    fs.setPermission('prompt')
    expect(await backend.isReachable()).toBe(false)
  })

  it('separates a lapsed grant from a vanished folder', async () => {
    // The remedies are opposite — one is a click, the other is plugging a
    // drive back in — so reporting the wrong one sends the user hunting the
    // wrong problem.
    fs.setPermission('prompt')
    expect(await backend.unreachableReason()).toBe('denied')

    fs.setPermission('granted')
    fs.unmount()
    expect(await backend.unreachableReason()).toBe('not-found')
  })

  it('exposes the picked folder name as the label', () => {
    expect(new FsAccessBackend(createFakeFs('Dropbox').root).label).toBe('Dropbox')
  })
})

describe('mirror/fs-access — error mapping', () => {
  /** A handle whose every operation throws, so the mapping table is reachable. */
  function throwing(err: unknown): MirrorDirectoryHandle {
    const boom = () => {
      throw err
    }
    return {
      kind: 'directory',
      name: 'boom',
      getDirectoryHandle: boom,
      getFileHandle: boom,
      removeEntry: boom,
      entries: boom,
    } as unknown as MirrorDirectoryHandle
  }

  const cases: [string, MirrorErrorKind][] = [
    ['NotFoundError', 'not-found'],
    ['NotAllowedError', 'denied'],
    ['NoModificationAllowedError', 'locked'],
    ['QuotaExceededError', 'quota'],
  ]

  it.each(cases)('maps %s to %s', async (name, kind) => {
    // Every one of these routes to a different user-facing outcome — reconnect,
    // back off, report the folder full — so a wrong entry here is a silent
    // behaviour change with no failing assertion anywhere else.
    const b = new FsAccessBackend(throwing(new DOMException('x', name)))
    expect(await kindOf(() => b.writeTextFile(['c.age'], 'x'))).toBe(kind)
  })

  it('maps an unrecognised failure to other, never to a retryable kind', async () => {
    // `transient` would be retried forever; `other` pauses and reports. An
    // unclassified failure must not be assumed recoverable.
    const b = new FsAccessBackend(throwing(new TypeError('boom')))
    expect(await kindOf(() => b.writeTextFile(['c.age'], 'x'))).toBe('other')
  })

  it('preserves the underlying error name for the status surface', async () => {
    // Only the name — a File System Access *message* can carry a filesystem
    // path, which is exactly what this app keeps out of the UI and its logs.
    const b = new FsAccessBackend(
      throwing(new DOMException('/Users/x/secret', 'InvalidStateError')),
    )
    try {
      await b.writeTextFile(['c.age'], 'x')
      expect.unreachable('write should have thrown')
    } catch (err) {
      expect(err).toBeInstanceOf(MirrorIOError)
      expect((err as MirrorIOError).sourceName).toBe('InvalidStateError')
      expect((err as MirrorIOError).message).not.toContain('secret')
    }
  })

  it('does not double-wrap a MirrorIOError', async () => {
    const b = new FsAccessBackend(throwing(new MirrorIOError('skew', 'Whatever')))
    expect(await kindOf(() => b.writeTextFile(['c.age'], 'x'))).toBe('skew')
  })

  it('asMirrorDirectory is the single place the DOM handle is widened', () => {
    const handle = fs.root as unknown as FileSystemDirectoryHandle
    expect(asMirrorDirectory(handle)).toBe(fs.root)
  })
})
