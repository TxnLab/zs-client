// The only module that talks to the File System Access API.
//
// Everything above this file works against `MirrorBackend`; everything inside
// it works against the minimal structural interfaces below rather than the DOM
// types, for two reasons. The DOM lib does not type the parts we need —
// `entries()` lives in lib.dom.asynciterable, which this project does not
// include, and `queryPermission` / `requestPermission` come from a separate
// spec and are not declared at all. And jsdom has no File System Access API
// whatsoever, so the entire mirror would be untestable without a seam a fake
// can satisfy. Widening structurally rather than declaring ambient globals
// follows `MinimalGpu` in router/worker/inference.ts.

import {
  MirrorIOError,
  type MirrorBackend,
  type MirrorErrorKind,
  type ScannedFile,
} from '../backend.ts'

export type PermissionMode = 'read' | 'readwrite'

export interface MirrorWritable {
  write(data: string | Uint8Array): Promise<void>
  close(): Promise<void>
}

export interface MirrorFileHandle {
  readonly kind: 'file'
  readonly name: string
  getFile(): Promise<{
    size: number
    lastModified: number
    text(): Promise<string>
    arrayBuffer(): Promise<ArrayBuffer>
  }>
  createWritable(options?: { keepExistingData?: boolean }): Promise<MirrorWritable>
}

export interface MirrorDirectoryHandle {
  readonly kind: 'directory'
  readonly name: string
  getDirectoryHandle(name: string, options?: { create?: boolean }): Promise<MirrorDirectoryHandle>
  getFileHandle(name: string, options?: { create?: boolean }): Promise<MirrorFileHandle>
  removeEntry(name: string, options?: { recursive?: boolean }): Promise<void>
  entries(): AsyncIterableIterator<[string, MirrorDirectoryHandle | MirrorFileHandle]>
  queryPermission?(descriptor: { mode: PermissionMode }): Promise<PermissionState>
  requestPermission?(descriptor: { mode: PermissionMode }): Promise<PermissionState>
}

/**
 * A real `FileSystemDirectoryHandle` satisfies `MirrorDirectoryHandle`
 * structurally, but TypeScript cannot see it because of the untyped members
 * above. This is the single place that assertion is made.
 */
export function asMirrorDirectory(handle: FileSystemDirectoryHandle): MirrorDirectoryHandle {
  return handle as unknown as MirrorDirectoryHandle
}

// ─── Error classification ───────────────────────────────────────────

function isNotFound(err: unknown): boolean {
  return err instanceof DOMException && err.name === 'NotFoundError'
}

/**
 * The thrown value's `name`, without assuming it is an `Error`.
 *
 * `instanceof Error` is the obvious spelling and it is wrong here: jsdom's
 * `DOMException` does not extend `Error`, so under test every unmapped
 * DOMException collapsed to a bare `"Error"` and the status surface lost the
 * one detail it reports. Real browsers do extend it, which is exactly why this
 * would have survived to production unnoticed.
 */
function nameOf(err: unknown): string {
  if (typeof err === 'object' && err !== null && 'name' in err) {
    const name = (err as { name?: unknown }).name
    if (typeof name === 'string' && name.length > 0) return name
  }
  return 'Error'
}

/**
 * Map a File System Access failure onto the port's vocabulary.
 *
 * The four names below are the whole taxonomy this API produces that we can act
 * on: the folder went away, the grant lapsed, the sync client is holding the
 * file open, the disk is full. Anything else is `other` — deliberately not
 * `transient`, since retrying an unclassified failure forever is how a mirror
 * spins instead of reporting.
 */
function toMirrorError(err: unknown): MirrorIOError {
  if (err instanceof MirrorIOError) return err
  if (err instanceof DOMException) {
    switch (err.name) {
      case 'NotFoundError':
        return new MirrorIOError('not-found', err.name, { cause: err })
      case 'NotAllowedError':
        return new MirrorIOError('denied', err.name, { cause: err })
      // Transient by nature — Dropbox and Drive both lock briefly while
      // uploading — so callers back off and retry rather than pausing.
      case 'NoModificationAllowedError':
        return new MirrorIOError('locked', err.name, { cause: err })
      case 'QuotaExceededError':
        return new MirrorIOError('quota', err.name, { cause: err })
    }
  }
  return new MirrorIOError('other', nameOf(err), { cause: err })
}

/**
 * Run a backend method, converting whatever escapes into a `MirrorIOError`.
 *
 * Conversion happens here, at the public boundary, rather than inside each
 * helper — the helpers below still reason in `DOMException` names because that
 * is what the API they wrap actually throws, and rewriting them to catch and
 * re-throw a translated error at every level would add a layer of indirection
 * to hide a distinction that only matters once.
 */
async function guard<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn()
  } catch (err) {
    throw toMirrorError(err)
  }
}

// ─── Permissions ────────────────────────────────────────────────────

export async function queryPermission(
  root: MirrorDirectoryHandle,
  mode: PermissionMode = 'readwrite',
): Promise<PermissionState> {
  // Absent in the fake and in any browser that ships handles without the
  // permissions extension; treat that as already-granted rather than
  // blocking, since the subsequent read or write will fail loudly anyway.
  if (!root.queryPermission) return 'granted'
  return root.queryPermission({ mode })
}

/**
 * Re-request access. Only works inside a user gesture: after a browser
 * restart a persisted handle typically comes back in state `prompt`, and the
 * only way out of it is a real click. That is why the UI has an explicit
 * "Reconnect" affordance rather than retrying quietly in the background.
 */
export async function requestPermission(
  root: MirrorDirectoryHandle,
  mode: PermissionMode = 'readwrite',
): Promise<PermissionState> {
  if (!root.requestPermission) return 'granted'
  return root.requestPermission({ mode })
}

// ─── Directory walking ──────────────────────────────────────────────

async function ensureDir(
  root: MirrorDirectoryHandle,
  segments: readonly string[],
): Promise<MirrorDirectoryHandle> {
  let dir = root
  for (const segment of segments) {
    dir = await dir.getDirectoryHandle(segment, { create: true })
  }
  return dir
}

/** Resolve a directory without creating it. Null when any segment is missing. */
async function getDir(
  root: MirrorDirectoryHandle,
  segments: readonly string[],
): Promise<MirrorDirectoryHandle | null> {
  let dir = root
  for (const segment of segments) {
    try {
      dir = await dir.getDirectoryHandle(segment)
    } catch (err) {
      if (isNotFound(err)) return null
      throw err
    }
  }
  return dir
}

/** Immediate child entry names, files and directories alike. Used for marker probing. */
export async function listEntryNames(root: MirrorDirectoryHandle): Promise<string[]> {
  const names: string[] = []
  for await (const [name] of root.entries()) names.push(name)
  return names
}

/**
 * The scan cache's change token, for a filesystem.
 *
 * Size and mtime together answer "are these the bytes I already parsed?" — the
 * only question `pull.ts` asks of it. Both parts are needed: a sync client that
 * replicates a change while preserving the mtime (rsync-style, and
 * `writeKeepingMtime` in the fake models exactly this) would slip past an
 * mtime-only check.
 *
 * **The separator is load-bearing, not formatting.** The encoding has to be
 * injective over the pair: concatenating the two numbers bare, or summing them,
 * collides for real inputs — a file rewritten a millisecond later and one byte
 * shorter yields the identical token. `pull.ts` invalidates the cache only when
 * the token moves, so a collision is not a stale read that heals next pass; the
 * peer's edit is dropped permanently. Exported for the test that pins this.
 */
export function revisionOf(size: number, lastModified: number): string {
  return `${size}:${lastModified}`
}

/**
 * Mirror backend over a picked directory.
 *
 * Holds the handle rather than taking it per call, so the port's methods carry
 * only paths and the engine can hand one object to push and pull alike.
 */
export class FsAccessBackend implements MirrorBackend {
  readonly kind = 'fs-access' as const

  constructor(private readonly root: MirrorDirectoryHandle) {}

  get label(): string {
    return this.root.name
  }

  /** Escape hatch for the two things that are genuinely handle-shaped: provider
   *  marker probing, and the permission ceremony around connect / reconnect. */
  get handle(): MirrorDirectoryHandle {
    return this.root
  }

  async isReachable(): Promise<boolean> {
    try {
      if ((await queryPermission(this.root)) !== 'granted') return false
      // Touching the iterator is the cheapest operation that actually reaches
      // the filesystem; `queryPermission` alone can succeed on a stale handle.
      await this.root.entries().next()
      return true
    } catch {
      return false
    }
  }

  async unreachableReason(): Promise<MirrorErrorKind> {
    try {
      // A lapsed grant and a vanished folder both stop the walk above, and the
      // remedies are opposite — one is a click, the other is plugging a drive
      // back in — so the permission state is what separates them.
      if ((await queryPermission(this.root)) !== 'granted') return 'denied'
    } catch {
      return 'other'
    }
    return 'not-found'
  }

  async reconnect(): Promise<boolean> {
    return (await requestPermission(this.root)) === 'granted'
  }

  async readTextFile(segments: readonly string[]): Promise<string | null> {
    return guard(async () => {
      const handle = await this.fileForRead(segments)
      if (!handle) return null
      try {
        return await (await handle.getFile()).text()
      } catch (err) {
        if (isNotFound(err)) return null
        throw err
      }
    })
  }

  /**
   * Write a file, creating its directories.
   *
   * `createWritable()` writes to a swap file and swaps it in on `close()`, so a
   * crash mid-write leaves the previous contents rather than a truncated file.
   * Belt-and-braces beyond that: every file we write is sealed, so a torn one
   * simply fails authentication on read and is skipped until it changes — a
   * half-written file can never be mistaken for a real record.
   */
  async writeTextFile(segments: readonly string[], contents: string): Promise<void> {
    return guard(() => this.write(segments, contents))
  }

  async readBinaryFile(segments: readonly string[]): Promise<Uint8Array | null> {
    return guard(async () => {
      const handle = await this.fileForRead(segments)
      if (!handle) return null
      try {
        return new Uint8Array(await (await handle.getFile()).arrayBuffer())
      } catch (err) {
        if (isNotFound(err)) return null
        throw err
      }
    })
  }

  async writeBinaryFile(segments: readonly string[], contents: Uint8Array): Promise<void> {
    return guard(() => this.write(segments, contents))
  }

  async removeFile(segments: readonly string[]): Promise<void> {
    return guard(async () => {
      const dir = await getDir(this.root, segments.slice(0, -1))
      if (!dir) return
      try {
        await dir.removeEntry(segments[segments.length - 1])
      } catch (err) {
        if (isNotFound(err)) return
        throw err
      }
    })
  }

  async removeDirIfEmpty(segments: readonly string[]): Promise<boolean> {
    return guard(async () => {
      const dir = await getDir(this.root, segments)
      if (!dir) return false
      for await (const _entry of dir.entries()) return false
      const parent = await getDir(this.root, segments.slice(0, -1))
      if (!parent) return false
      try {
        await parent.removeEntry(segments[segments.length - 1])
        return true
      } catch {
        // Racing another writer, or a provider holding it open. It will be
        // empty again next pass.
        return false
      }
    })
  }

  /**
   * Enumerate every file beneath `segments`, depth-first.
   *
   * Reports a revision alongside each path so the caller can skip files it has
   * already read: opening every record on every poll would be pathological once
   * an archive holds pasted images, which ride inline in the message priv blob
   * at up to 20 MB each.
   */
  async walkFiles(segments: readonly string[]): Promise<ScannedFile[]> {
    return guard(async () => {
      const start = await getDir(this.root, segments)
      if (!start) return []
      const out: ScannedFile[] = []
      const stack: { dir: MirrorDirectoryHandle; prefix: string[] }[] = [
        { dir: start, prefix: [...segments] },
      ]
      while (stack.length > 0) {
        const { dir, prefix } = stack.pop()!
        for await (const [name, handle] of dir.entries()) {
          const next = [...prefix, name]
          if (handle.kind === 'directory') {
            stack.push({ dir: handle, prefix: next })
            continue
          }
          try {
            const file = await handle.getFile()
            out.push({ segments: next, revision: revisionOf(file.size, file.lastModified) })
          } catch (err) {
            // A file that vanished mid-walk (the sync client moving it into
            // place) is not an error — the next pass will see it.
            if (!isNotFound(err)) throw err
          }
        }
      }
      return out
    })
  }

  async listSubdirectories(segments: readonly string[]): Promise<string[]> {
    return guard(async () => {
      const dir = await getDir(this.root, segments)
      if (!dir) return []
      const names: string[] = []
      for await (const [name, handle] of dir.entries()) {
        if (handle.kind === 'directory') names.push(name)
      }
      return names
    })
  }

  private async fileForRead(segments: readonly string[]): Promise<MirrorFileHandle | null> {
    const dir = await getDir(this.root, segments.slice(0, -1))
    if (!dir) return null
    try {
      return await dir.getFileHandle(segments[segments.length - 1])
    } catch (err) {
      if (isNotFound(err)) return null
      throw err
    }
  }

  private async write(segments: readonly string[], contents: string | Uint8Array): Promise<void> {
    const dir = await ensureDir(this.root, segments.slice(0, -1))
    const handle = await dir.getFileHandle(segments[segments.length - 1], { create: true })
    const writable = await handle.createWritable()
    // A throw from `write` propagates without `close()` being reached, which is
    // exactly the abort we want: `close()` is what swaps the swap file in, so
    // failing before it leaves the previous contents intact.
    await writable.write(contents)
    await writable.close()
  }
}
