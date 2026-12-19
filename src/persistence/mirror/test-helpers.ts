// In-memory File System Access fake.
//
// jsdom implements none of the File System Access API, so without this the
// entire mirror — push, pull, merge application, GC, the sweeper — would only
// be exercisable by hand in a real browser. Everything worth pinning here is
// a failure mode (a torn file, a revoked permission, a locked file, a
// provider forking a path into a conflict copy), and those are precisely the
// things that never reproduce on demand in a manual pass.
//
// Not a `.test.ts` file, so vitest does not collect it — same convention as
// `state/conversation/test-helpers.ts` and `src/test/use-mobile.ts`.

import {
  FsAccessBackend,
  type MirrorDirectoryHandle,
  type MirrorFileHandle,
  type MirrorWritable,
} from './backends/fs-access.ts'
import type { MirrorBackend } from './backend.ts'

function notFound(name: string): DOMException {
  return new DOMException(`${name} not found`, 'NotFoundError')
}

// Bytes, uniformly — a real filesystem stores bytes, and sealed records are
// written as raw AGE ciphertext rather than base64 text. Text helpers encode
// and decode at the edges so tests can still speak in strings.
interface FakeFile {
  contents: Uint8Array
  lastModified: number
}

function toBytes(data: string | Uint8Array): Uint8Array {
  return typeof data === 'string' ? new TextEncoder().encode(data) : data
}

function concatBytes(a: Uint8Array, b: Uint8Array): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(a.length + b.length)
  out.set(a)
  out.set(b, a.length)
  return out
}

/** Shared mutable state for one fake tree, so faults can be injected by path. */
class FakeVolume {
  /** Absolute path (slash-joined) → file. Directories are implied by prefixes. */
  readonly files = new Map<string, FakeFile>()
  readonly dirs = new Set<string>([''])
  permission: PermissionState = 'granted'
  clock = 1_000_000
  /** Path → the DOMException name its next write throws once. */
  readonly failWriteOnce = new Map<string, string>()
  /** Paths whose writes always throw NoModificationAllowedError. */
  readonly locked = new Set<string>()
  /** Paths whose next close() truncates instead of committing. */
  readonly truncateOnClose = new Set<string>()
  /**
   * Paths that vanish on their next `getFile()`, while still being yielded by
   * `entries()`. Models the sync client moving a file into place mid-walk —
   * the one race `walkFiles` tolerates, and otherwise unreachable from a test.
   */
  readonly vanishOnNextStat = new Set<string>()
  /** When set, every operation throws NotFoundError — the folder went away. */
  unmounted = false
  /** When set, every write throws QuotaExceededError — the disk is full. */
  outOfSpace = false
  writes = 0
  /** `getFile()` — a metadata stat. Cheap, and unavoidable when enumerating. */
  stats = 0
  /** `text()` — actually pulling the bytes. This is the expensive one a scan
   *  cache exists to avoid, since a message blob can carry a 20 MB image. */
  reads = 0

  tick(): number {
    this.clock += 1000
    return this.clock
  }
}

function join(prefix: string, name: string): string {
  return prefix === '' ? name : `${prefix}/${name}`
}

class FakeWritable implements MirrorWritable {
  private buffer = new Uint8Array(0)
  constructor(
    private readonly vol: FakeVolume,
    private readonly path: string,
  ) {}

  async write(data: string | Uint8Array): Promise<void> {
    if (this.vol.unmounted) throw notFound(this.path)
    if (this.vol.permission !== 'granted') {
      throw new DOMException('permission lapsed', 'NotAllowedError')
    }
    if (this.vol.locked.has(this.path)) {
      throw new DOMException('file is locked', 'NoModificationAllowedError')
    }
    if (this.vol.outOfSpace) {
      throw new DOMException('no space left', 'QuotaExceededError')
    }
    const failAs = this.vol.failWriteOnce.get(this.path)
    if (failAs !== undefined) {
      this.vol.failWriteOnce.delete(this.path)
      throw new DOMException('write failed', failAs)
    }
    this.buffer = concatBytes(this.buffer, toBytes(data))
  }

  async close(): Promise<void> {
    if (this.vol.unmounted) throw notFound(this.path)
    // Models a file the sync client has replicated only partially: the bytes
    // that land are a prefix of the real ones, so the seal fails to
    // authenticate and the reader must skip it rather than mis-parse it.
    const contents = this.vol.truncateOnClose.has(this.path)
      ? this.buffer.slice(0, Math.floor(this.buffer.length / 2))
      : this.buffer
    this.vol.truncateOnClose.delete(this.path)
    this.vol.files.set(this.path, { contents, lastModified: this.vol.tick() })
    this.vol.writes++
  }
}

class FakeFileHandle implements MirrorFileHandle {
  readonly kind = 'file' as const
  constructor(
    private readonly vol: FakeVolume,
    private readonly path: string,
    readonly name: string,
  ) {}

  async getFile() {
    if (this.vol.unmounted) throw notFound(this.path)
    if (this.vol.vanishOnNextStat.has(this.path)) {
      this.vol.vanishOnNextStat.delete(this.path)
      throw notFound(this.path)
    }
    const file = this.vol.files.get(this.path)
    if (!file) throw notFound(this.path)
    this.vol.stats++
    const { contents, lastModified } = file
    return {
      size: contents.length,
      lastModified,
      text: async () => {
        this.vol.reads++
        return new TextDecoder().decode(contents)
      },
      arrayBuffer: async () => {
        this.vol.reads++
        return contents.slice().buffer
      },
    }
  }

  async createWritable(): Promise<MirrorWritable> {
    if (this.vol.unmounted) throw notFound(this.path)
    return new FakeWritable(this.vol, this.path)
  }
}

class FakeDirectoryHandle implements MirrorDirectoryHandle {
  readonly kind = 'directory' as const
  constructor(
    private readonly vol: FakeVolume,
    private readonly path: string,
    readonly name: string,
  ) {}

  private assertLive(): void {
    if (this.vol.unmounted) throw notFound(this.path)
  }

  async getDirectoryHandle(
    name: string,
    options?: { create?: boolean },
  ): Promise<MirrorDirectoryHandle> {
    this.assertLive()
    const child = join(this.path, name)
    if (!this.vol.dirs.has(child)) {
      if (!options?.create) throw notFound(child)
      if (this.vol.permission !== 'granted') {
        throw new DOMException('permission lapsed', 'NotAllowedError')
      }
      this.vol.dirs.add(child)
    }
    return new FakeDirectoryHandle(this.vol, child, name)
  }

  async getFileHandle(name: string, options?: { create?: boolean }): Promise<MirrorFileHandle> {
    this.assertLive()
    const child = join(this.path, name)
    if (!this.vol.files.has(child)) {
      if (!options?.create) throw notFound(child)
      if (this.vol.permission !== 'granted') {
        throw new DOMException('permission lapsed', 'NotAllowedError')
      }
      // Not committed until close(); an empty placeholder would let a reader
      // observe a file that no writer has finished producing.
    }
    return new FakeFileHandle(this.vol, child, name)
  }

  async removeEntry(name: string, options?: { recursive?: boolean }): Promise<void> {
    this.assertLive()
    const child = join(this.path, name)
    if (this.vol.files.delete(child)) return
    if (this.vol.dirs.has(child)) {
      if (options?.recursive) {
        for (const p of [...this.vol.files.keys()]) {
          if (p.startsWith(`${child}/`)) this.vol.files.delete(p)
        }
        for (const d of [...this.vol.dirs]) {
          if (d.startsWith(`${child}/`)) this.vol.dirs.delete(d)
        }
      }
      this.vol.dirs.delete(child)
      return
    }
    throw notFound(child)
  }

  async *entries(): AsyncIterableIterator<[string, MirrorDirectoryHandle | MirrorFileHandle]> {
    this.assertLive()
    const prefix = this.path === '' ? '' : `${this.path}/`
    const seen = new Set<string>()
    for (const dir of this.vol.dirs) {
      if (dir === '' || !dir.startsWith(prefix)) continue
      const rest = dir.slice(prefix.length)
      if (rest === '' || rest.includes('/')) continue
      if (seen.has(rest)) continue
      seen.add(rest)
      yield [rest, new FakeDirectoryHandle(this.vol, dir, rest)]
    }
    for (const path of this.vol.files.keys()) {
      if (!path.startsWith(prefix)) continue
      const rest = path.slice(prefix.length)
      if (rest === '' || rest.includes('/')) continue
      if (seen.has(rest)) continue
      seen.add(rest)
      yield [rest, new FakeFileHandle(this.vol, path, rest)]
    }
  }

  async queryPermission(): Promise<PermissionState> {
    return this.vol.permission
  }

  async requestPermission(): Promise<PermissionState> {
    // A real re-grant needs a user gesture; the fake models the successful
    // outcome, and tests that care about the refusal set `denied` explicitly.
    if (this.vol.permission === 'denied') return 'denied'
    this.vol.permission = 'granted'
    return 'granted'
  }
}

export interface FakeFs {
  /** The raw handle, for the two surfaces that are legitimately handle-shaped:
   *  provider marker probing, and the permission ceremony in `engine.ts`. */
  root: MirrorDirectoryHandle
  /** The same volume as a `MirrorBackend` — what push, pull and the engine take. */
  backend: MirrorBackend
  /** Seed or inspect contents directly, bypassing the handle API. */
  write(path: string, contents: string): void
  /**
   * Seed raw bytes. Needed wherever the content is real ciphertext: AGE output
   * is binary, so round-tripping it through `write` (which encodes a string)
   * replaces every non-UTF-8 byte with U+FFFD and the seal stops
   * authenticating. The symmetric partner of `readBytes`.
   */
  writeBytes(path: string, contents: Uint8Array): void
  read(path: string): string | undefined
  /** Raw bytes, for asserting on-disk encoding. */
  readBytes(path: string): Uint8Array | undefined
  has(path: string): boolean
  paths(): string[]
  /** Directories that exist, including ones left empty. */
  dirs(): string[]
  remove(path: string): void
  /**
   * Counters, so a test can assert a scan did not re-read unchanged files.
   * `stats` counts metadata lookups (unavoidable when enumerating); `reads`
   * counts content pulls, which is the cost the scan cache exists to avoid.
   */
  stats(): { reads: number; writes: number; stats: number }
  resetStats(): void
  // Fault injection.
  setPermission(state: PermissionState): void
  /**
   * Fail one write. `errorName` picks which DOMException, which is how a
   * failure can be steered at a *specific* branch of the error mapping —
   * `NotAllowedError` mid-pass reaches `pause()`'s denied branch, which the
   * reachability probe short-circuits and so no other hook can reach.
   */
  failNextWrite(path: string, errorName?: string): void
  lock(path: string): void
  unlock(path: string): void
  truncateNextClose(path: string): void
  /** Make one `getFile()` report the file gone, as if it moved mid-walk. */
  vanishNextStat(path: string): void
  /** Fail every write with QuotaExceededError — the disk is full. */
  fillDisk(): void
  unmount(): void
  remount(): void
  /** Fork a path the way Dropbox/Drive do when two machines write it at once. */
  makeConflictCopy(path: string, suffix?: string): string
  /** Advance the mtime of an existing file without changing its bytes. */
  touch(path: string): void
  /**
   * Replace a file's bytes while PRESERVING its mtime — what rsync-style
   * sync clients do when they replicate a change. A freshness check that
   * trusts the mtime alone never notices these.
   */
  writeKeepingMtime(path: string, contents: string): void
}

/**
 * `rootName` stands in for what `showDirectoryPicker()` actually gives back:
 * the picked folder's leaf name and nothing else — no parent, no path. Tests
 * for provider recognition depend on that being the only identity available.
 */
export function createFakeFs(rootName = ''): FakeFs {
  const vol = new FakeVolume()
  const root = new FakeDirectoryHandle(vol, '', rootName)

  function ensureDirsFor(path: string): void {
    const parts = path.split('/')
    let acc = ''
    for (let i = 0; i < parts.length - 1; i++) {
      acc = acc === '' ? parts[i] : `${acc}/${parts[i]}`
      vol.dirs.add(acc)
    }
  }

  return {
    root,
    // A real backend over the fake volume, not a second fake. The port's own
    // logic — the walk, the revision token, the DOMException-to-MirrorIOError
    // mapping — is then exercised by every push/pull test rather than being
    // stubbed out of them, which is where a mapping regression would hide.
    backend: new FsAccessBackend(root),
    write(path, contents) {
      ensureDirsFor(path)
      vol.files.set(path, { contents: toBytes(contents), lastModified: vol.tick() })
    },
    writeBytes(path, contents) {
      ensureDirsFor(path)
      vol.files.set(path, { contents, lastModified: vol.tick() })
    },
    read(path) {
      const file = vol.files.get(path)
      return file ? new TextDecoder().decode(file.contents) : undefined
    },
    readBytes(path) {
      return vol.files.get(path)?.contents
    },
    has(path) {
      return vol.files.has(path)
    },
    paths() {
      return [...vol.files.keys()].sort()
    },
    dirs() {
      return [...vol.dirs].filter((d) => d !== '').sort()
    },
    remove(path) {
      vol.files.delete(path)
    },
    stats() {
      return { reads: vol.reads, writes: vol.writes, stats: vol.stats }
    },
    resetStats() {
      vol.reads = 0
      vol.writes = 0
      vol.stats = 0
    },
    setPermission(state) {
      vol.permission = state
    },
    failNextWrite(path, errorName = 'InvalidStateError') {
      vol.failWriteOnce.set(path, errorName)
    },
    lock(path) {
      vol.locked.add(path)
    },
    unlock(path) {
      vol.locked.delete(path)
    },
    truncateNextClose(path) {
      vol.truncateOnClose.add(path)
    },
    vanishNextStat(path) {
      vol.vanishOnNextStat.add(path)
    },
    fillDisk() {
      vol.outOfSpace = true
    },
    unmount() {
      vol.unmounted = true
    },
    remount() {
      vol.unmounted = false
    },
    makeConflictCopy(path, suffix = ' (1)') {
      const file = vol.files.get(path)
      if (!file) throw new Error(`no such file to fork: ${path}`)
      const dot = path.lastIndexOf('.age')
      const forked = dot < 0 ? `${path}${suffix}` : `${path.slice(0, dot)}${suffix}.age`
      vol.files.set(forked, { ...file, lastModified: vol.tick() })
      return forked
    },
    touch(path) {
      const file = vol.files.get(path)
      if (file) vol.files.set(path, { ...file, lastModified: vol.tick() })
    },
    writeKeepingMtime(path, contents) {
      const file = vol.files.get(path)
      if (!file) throw new Error(`no such file: ${path}`)
      vol.files.set(path, { contents: toBytes(contents), lastModified: file.lastModified })
    },
  }
}
