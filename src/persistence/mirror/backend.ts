// The transport port: everything the mirror needs from a place to put files.
//
// `paths.ts` and `types.ts` were already storage-neutral — segment arrays and
// HLC-stamped envelopes, with nothing File-System-Access-shaped in either. Only
// the transport was Chromium-bound, and only because `fs.ts` was the one thing
// push/pull/engine could talk to. This interface is that seam made explicit, so
// a second backend (a bucket reached over `fetch`, for the browsers with no
// File System Access API at all) can be added without any of them changing.
//
// Two decisions worth stating, because both look arbitrary and neither is:
//
//   1. **The port is flat functions over segment arrays, not a virtual
//      directory handle.** A handle-shaped port would force any remote backend
//      to make one request per directory *and* one per file on every walk. The
//      flat surface maps onto a prefix listing one-to-one instead.
//   2. **`ScannedFile` carries an opaque `revision`, not size + mtime.** The
//      scan cache only ever asks "are these the bytes I already parsed?", which
//      a stat pair answers on a filesystem and an entity tag answers over HTTP.
//      Naming the question rather than one storage's answer to it is what keeps
//      `pull.ts` from having to know which backend it is talking to.

/**
 * What went wrong, in terms the shared code and the UI can act on.
 *
 * Each backend normalises its own failures into this. The alternative — letting
 * `DOMException` names leak upward, as they did before the port — cannot
 * survive a second backend: a `fetch` rejection has no `.name` worth switching
 * on, and a 403 is not a `DOMException` at all.
 */
export type MirrorErrorKind =
  /** No such file, directory, or bucket. Folded into `null` by the read paths. */
  | 'not-found'
  /** Permission lapsed or was revoked; credentials rejected. */
  | 'denied'
  /** Transient hold by another writer — a sync client mid-upload, or a rate limit. */
  | 'locked'
  /** Out of space. */
  | 'quota'
  /**
   * The request never reached the target. Reserved for the case a browser
   * cannot describe — a CORS rejection surfaces as a bare `TypeError` with no
   * status and no body — which is why it must not be reported as "offline".
   */
  | 'blocked'
  /** Signed-request clock drift. Distinct from `denied`: the fix is the clock. */
  | 'skew'
  /** Retryable, cause unknown. */
  | 'transient'
  | 'other'

/**
 * The only error type a `MirrorBackend` method may throw.
 *
 * `sourceName` preserves the underlying error's name so the status surface can
 * still report *what* failed. Only the name — never the message: a File System
 * Access message can carry a filesystem path, and a path is exactly the kind of
 * thing this app keeps out of the UI and out of logs.
 */
export class MirrorIOError extends Error {
  readonly kind: MirrorErrorKind
  readonly sourceName: string

  constructor(kind: MirrorErrorKind, sourceName: string, options?: { cause?: unknown }) {
    super(`mirror io: ${kind} (${sourceName})`, options)
    this.name = 'MirrorIOError'
    this.kind = kind
    this.sourceName = sourceName
  }
}

/** Narrowing helper, so call sites read as a question about the failure. */
export function isMirrorErrorKind(err: unknown, kind: MirrorErrorKind): boolean {
  return err instanceof MirrorIOError && err.kind === kind
}

export interface ScannedFile {
  /** Path relative to the mirror target, as segments. */
  segments: string[]
  /**
   * Opaque change token. Equal means the bytes are the bytes we already
   * parsed — nothing else about it is defined, and nothing may parse it.
   */
  revision: string
}

/**
 * Which transport a connection uses.
 *
 * Named rather than inlined because the status surface has to switch on it:
 * "reconnect this folder" and "check the bucket's CORS policy" are different
 * instructions, and only the transport says which one the user needs.
 */
export type MirrorBackendKind = 'fs-access' | 's3'

export interface MirrorBackend {
  readonly kind: MirrorBackendKind
  /** For status copy: the folder's name, or `bucket/prefix`. */
  readonly label: string

  /**
   * Is the target actually there, right now?
   *
   * Needed because the read helpers fold "missing" into `null`, which makes an
   * unplugged drive or a revoked permission look exactly like an empty folder.
   * Nothing here deletes on absence, so that confusion cannot destroy data —
   * but it would let the mirror report "up to date" while syncing against
   * nothing.
   */
  isReachable(): Promise<boolean>

  /**
   * Why not? Called only after `isReachable()` returned false, to choose the
   * paused reason the user sees.
   *
   * Required rather than optional because every backend can answer it and the
   * distinction is load-bearing: "reconnect this folder" and "this folder is
   * gone" are different instructions, and showing the wrong one sends the user
   * hunting the wrong problem.
   */
  unreachableReason(): Promise<MirrorErrorKind>

  readTextFile(segments: readonly string[]): Promise<string | null>
  writeTextFile(segments: readonly string[], contents: string): Promise<void>

  /**
   * Sealed records move as raw bytes, never base64 text: the payload is AGE
   * ciphertext, and base64-ing it would inflate every record by a third for no
   * benefit. The text pair above exists for the manifest and nothing else.
   */
  readBinaryFile(segments: readonly string[]): Promise<Uint8Array | null>
  writeBinaryFile(segments: readonly string[], contents: Uint8Array): Promise<void>

  /** Missing is success — the goal is absence, not the act. */
  removeFile(segments: readonly string[]): Promise<void>

  /**
   * Tidy a directory that has become empty. Returns whether it was removed; a
   * non-empty directory is left alone rather than treated as an error.
   *
   * Cosmetic, and legitimately a no-op for a backend with no real directories:
   * it exists because the folder is something the user opens in Finder, where
   * a scatter of empty `messages/xx/` directories after deleting a chat reads
   * as the delete not having worked.
   */
  removeDirIfEmpty(segments: readonly string[]): Promise<boolean>

  /** Every file beneath `segments`, with the token that says whether it moved. */
  walkFiles(segments: readonly string[]): Promise<ScannedFile[]>

  /** Immediate child directory names. Used to enumerate peer devices. */
  listSubdirectories(segments: readonly string[]): Promise<string[]>

  /**
   * Re-request a lapsed grant. File System Access only — it needs a user
   * gesture, which is why the UI carries an explicit "Reconnect" control rather
   * than retrying quietly. Absent means the concept does not apply to this
   * backend and the control should be hidden, not disabled.
   */
  reconnect?(): Promise<boolean>
}
