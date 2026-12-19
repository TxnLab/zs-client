// `MirrorBackend` over an S3-compatible bucket.
//
// This is the half of the mirror that reaches browsers the File System Access
// API never will — Safari, Firefox, every iOS engine, Chrome on Android. The
// tree it writes is byte-identical to the folder backend's, so a user can run
// one device on a synced folder and another on a bucket and they converge.
//
// The port's flat shape pays off here. A handle-shaped port would have forced
// one request per directory *and* one per file on every walk; `ListObjectsV2`
// answers `walkFiles` in one paginated call that already carries the size and
// entity tag of every object, so a scan costs no per-file request at all —
// strictly cheaper than the filesystem walk it replaces.

import {
  MirrorIOError,
  type MirrorBackend,
  type MirrorErrorKind,
  type ScannedFile,
} from '../../backend.ts'
import { S3Client, type FetchLike, type S3MirrorConfig } from './client.ts'

export type { S3MirrorConfig } from './client.ts'
export { S3Client } from './client.ts'

export class S3Backend implements MirrorBackend {
  readonly kind = 's3' as const
  private readonly client: S3Client
  /**
   * Why the last operation failed, for `unreachableReason`.
   *
   * A bucket has no "permission state" to query the way a directory handle
   * does, so the only evidence available is what just went wrong. Seeded with
   * `blocked` because on this backend an unproven failure is far likelier to
   * be CORS than anything else, and that is the answer that sends the user
   * somewhere useful.
   */
  private lastFailure: MirrorErrorKind = 'blocked'

  constructor(config: S3MirrorConfig, fetchImpl?: FetchLike, now?: () => Date) {
    this.client = new S3Client(config, fetchImpl, now)
  }

  get label(): string {
    return this.client.label
  }

  /** Credentials do not lapse the way a directory grant does. */
  readonly reconnect = undefined

  private async guard<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn()
    } catch (err) {
      if (err instanceof MirrorIOError) {
        this.lastFailure = err.kind
        throw err
      }
      const wrapped = new MirrorIOError('other', err instanceof Error ? err.name : 'Error', {
        cause: err,
      })
      this.lastFailure = wrapped.kind
      throw wrapped
    }
  }

  async isReachable(): Promise<boolean> {
    try {
      // Deliberately a LIST rather than a HEAD on the bucket. Listing is the
      // one operation a per-object CORS model cannot express — it is a GET on
      // the bucket itself — and it is exactly what `walkFiles` and
      // `listSubdirectories` depend on. A backend that could read, write and
      // delete but not enumerate would look healthy here and then fail to
      // pull anything, so the probe has to exercise the operation that
      // actually carries the risk.
      await this.client.listObjects({ prefix: this.client.key([]), maxKeys: 1 })
      return true
    } catch (err) {
      this.lastFailure = err instanceof MirrorIOError ? err.kind : 'other'
      return false
    }
  }

  async unreachableReason(): Promise<MirrorErrorKind> {
    return this.lastFailure
  }

  async readTextFile(segments: readonly string[]): Promise<string | null> {
    const bytes = await this.readBinaryFile(segments)
    return bytes === null ? null : new TextDecoder().decode(bytes)
  }

  async writeTextFile(segments: readonly string[], contents: string): Promise<void> {
    await this.writeBinaryFile(segments, new TextEncoder().encode(contents))
  }

  async readBinaryFile(segments: readonly string[]): Promise<Uint8Array | null> {
    return this.guard(() => this.client.getObject(segments))
  }

  /** Atomic per request — S3 has no partial write, so no swap-file dance. */
  async writeBinaryFile(segments: readonly string[], contents: Uint8Array): Promise<void> {
    return this.guard(() => this.client.putObject(segments, contents))
  }

  async removeFile(segments: readonly string[]): Promise<void> {
    return this.guard(() => this.client.deleteObject(segments))
  }

  /**
   * A no-op that reports doing nothing.
   *
   * S3 has no directories — a "folder" is a shared key prefix and vanishes on
   * its own when the last object under it goes. The FS backend's cosmetic
   * tidy-up has nothing to correspond to, and claiming otherwise would be a
   * lie the caller acts on.
   */
  async removeDirIfEmpty(_segments: readonly string[]): Promise<boolean> {
    return false
  }

  async walkFiles(segments: readonly string[]): Promise<ScannedFile[]> {
    return this.guard(async () => {
      const prefix = `${this.client.key(segments)}/`
      const out: ScannedFile[] = []
      let continuationToken: string | undefined
      do {
        const page = await this.client.listObjects({ prefix, continuationToken })
        for (const object of page.objects) {
          const relative = this.relativeSegments(object.key)
          // A key that does not sit under our prefix is not ours. Cannot
          // normally happen — the listing was prefix-scoped — but a shared
          // bucket makes "ignore what is not ours" the safe default.
          if (!relative) continue
          // A prefix "directory marker" is a zero-byte object whose key ends
          // in `/`. Some consoles create them; they are not records.
          if (object.key.endsWith('/')) continue
          out.push({
            segments: relative,
            // The entity tag IS the revision — it changes exactly when the
            // bytes do, which is the question the scan cache asks. Falling
            // back to size+mtime keeps a host that omits ETag (or a CORS
            // policy that forgot to expose the header) working, at the cost
            // of the mtime-preserving-rewrite case the FS backend also
            // cannot see.
            revision: object.etag || `${object.size}:${object.lastModified}`,
          })
        }
        continuationToken = page.continuationToken
      } while (continuationToken)
      return out
    })
  }

  async listSubdirectories(segments: readonly string[]): Promise<string[]> {
    return this.guard(async () => {
      const prefix = `${this.client.key(segments)}/`
      const names = new Set<string>()
      let continuationToken: string | undefined
      do {
        const page = await this.client.listObjects({
          prefix,
          delimiter: '/',
          continuationToken,
        })
        for (const common of page.commonPrefixes) {
          // `<prefix>/<name>/` -> `<name>`
          const leaf = common.slice(prefix.length).replace(/\/$/, '')
          if (leaf) names.add(leaf)
        }
        continuationToken = page.continuationToken
      } while (continuationToken)
      return [...names]
    })
  }

  /** Strip the configured prefix, returning null for a key outside it. */
  private relativeSegments(key: string): string[] | null {
    const base = this.client.key([])
    if (base === '') return key.split('/').filter(Boolean)
    if (!key.startsWith(`${base}/`)) return null
    return key
      .slice(base.length + 1)
      .split('/')
      .filter(Boolean)
  }
}
