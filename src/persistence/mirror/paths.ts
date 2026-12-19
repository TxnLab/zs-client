// Folder layout, and the parsing that turns a path back into a record
// identity.
//
// The layout's one job is that **every file has exactly one writer**:
//
//   <picked folder>/zs-chats/
//     manifest.json                    plaintext { format, version } only
//     devices/<deviceId>/
//       head.age
//       conversations/<convId>.age
//       messages/<xx>/<msgId>.age
//       tombstones/<recordId>.age
//
// A device writes, renames and deletes only inside `devices/<its own id>/`.
// That matters because a message record is NOT immutable in this codebase —
// `userMessageEdited` rewrites items in place, compaction re-persists every
// superseded turn, and receipt/usage listeners re-put after the terminal
// write — so a layout keyed only by record id would have device A and device
// B writing the same path. Dropbox, Drive and OneDrive respond to concurrent
// writes on one path by forking it into a "conflicted copy" and leaving the
// application to work out what happened. Namespacing by writer means that
// situation never arises in the first place; the sweeper below is a net for
// provider quirks, not the primary mechanism.

export const MIRROR_ROOT = 'zs-chats'
export const MANIFEST_NAME = 'manifest.json'
export const DEVICES_DIR = 'devices'
export const CONVERSATIONS_DIR = 'conversations'
export const MESSAGES_DIR = 'messages'
export const TOMBSTONES_DIR = 'tombstones'
export const HEAD_NAME = 'head.age'
export const SEALED_EXT = '.age'

/**
 * Fan messages across 256 buckets so no single directory holds tens of
 * thousands of entries — both the FS Access enumeration and the sync
 * clients' own indexers degrade badly on very wide directories.
 *
 * Derived from a checksum over the whole id rather than its first two
 * characters: record ids are UUIDs today, but nothing in the format requires
 * that, and a non-hex leading character would otherwise produce a bucket
 * name that round-trips inconsistently.
 */
export function bucketFor(id: string): string {
  let sum = 0
  for (let i = 0; i < id.length; i++) sum = (sum * 31 + id.charCodeAt(i)) & 0xff
  return sum.toString(16).padStart(2, '0')
}

export function deviceDir(deviceId: string): string[] {
  return [MIRROR_ROOT, DEVICES_DIR, deviceId]
}

export function headPath(deviceId: string): string[] {
  return [...deviceDir(deviceId), HEAD_NAME]
}

export function conversationPath(deviceId: string, conversationId: string): string[] {
  return [...deviceDir(deviceId), CONVERSATIONS_DIR, `${conversationId}${SEALED_EXT}`]
}

export function messagePath(deviceId: string, messageId: string): string[] {
  return [...deviceDir(deviceId), MESSAGES_DIR, bucketFor(messageId), `${messageId}${SEALED_EXT}`]
}

export function tombstonePath(deviceId: string, recordId: string): string[] {
  return [...deviceDir(deviceId), TOMBSTONES_DIR, `${recordId}${SEALED_EXT}`]
}

// Conflict-copy shapes, by provider. Matched against the basename with the
// `.age` extension already stripped.
//
// These are recognition patterns for cleanup only. They are deliberately NOT
// used to recover the record id for decryption in the normal path — see
// `recordIdFromFileName`, which strips them so the AAD (which binds the
// logical record identity, not the filename) still reproduces.
const CONFLICT_PATTERNS: RegExp[] = [
  // Syncthing: `foo.sync-conflict-20260821-140233-ABCD123`
  /\.sync-conflict-\d{8}-\d{6}-[A-Z0-9]+$/i,
  // Dropbox: `foo (conflicted copy 2026-08-21)` / `foo (Sam's conflicted copy 2026-08-21)`
  /\s*\([^)]*conflicted copy[^)]*\)$/i,
  // Google Drive / Windows dedupe: `foo (1)`
  /\s*\(\d+\)$/,
  // NOT matched: OneDrive's `foo-DESKTOP-ABC123` shape. Its suffix is a bare
  // alphanumeric run, which is indistinguishable from the last group of a
  // UUID (`…-446655440000`), so a pattern broad enough to catch it also
  // mangles valid record ids. Leaving such a file unrecognised costs one
  // ignored duplicate; mis-stripping an id would file a record under the
  // wrong identity, which is unrecoverable. Recognition is a convenience
  // here — the layout's one-writer-per-file rule is what actually prevents
  // conflict copies.
]

export function stripSealedExt(name: string): string {
  return name.endsWith(SEALED_EXT) ? name.slice(0, -SEALED_EXT.length) : name
}

export function isConflictCopy(name: string): boolean {
  const base = stripSealedExt(name)
  return CONFLICT_PATTERNS.some((re) => re.test(base))
}

/**
 * Recover the logical record id a file is carrying, undoing whatever suffix
 * a sync client bolted on. Needed because the envelope AAD binds
 * `mirror:v1:<deviceId>:<kind>:<recordId>` — the identity, not the path — so
 * a conflict copy must still be openable, otherwise the sweeper could never
 * read (and therefore never safely retire) provider litter.
 */
export function recordIdFromFileName(name: string): string {
  let base = stripSealedExt(name)
  for (const re of CONFLICT_PATTERNS) base = base.replace(re, '')
  return base
}

/**
 * Entries that are never mirror content. `.crswap` is Chrome's swap file for
 * an in-progress `createWritable()`; treating one as a record would mean
 * reading a deliberately half-written file on every scan.
 */
export function isIgnorableEntry(name: string): boolean {
  if (name === MANIFEST_NAME) return true
  if (name.endsWith('.crswap')) return true
  if (name.startsWith('.')) return true
  return !name.endsWith(SEALED_EXT)
}

export type ParsedPath =
  | { kind: 'head'; deviceId: string }
  | { kind: 'conv'; deviceId: string; recordId: string; conflict: boolean }
  | { kind: 'msg'; deviceId: string; recordId: string; conflict: boolean }
  | { kind: 'tomb'; deviceId: string; recordId: string; conflict: boolean }

/**
 * Parse a path relative to the picked directory back into an identity.
 * Returns null for anything that is not recognisably ours — an unknown
 * subdirectory, a stray file, a wrongly-nested record — so the scanner can
 * ignore foreign content rather than guessing at it.
 */
export function parseRelPath(segments: string[]): ParsedPath | null {
  if (segments.length < 4) return null
  if (segments[0] !== MIRROR_ROOT || segments[1] !== DEVICES_DIR) return null
  const deviceId = segments[2]
  if (!deviceId) return null

  if (segments.length === 4 && segments[3] === HEAD_NAME) return { kind: 'head', deviceId }

  const name = segments[segments.length - 1]
  if (isIgnorableEntry(name)) return null
  const recordId = recordIdFromFileName(name)
  if (!recordId) return null
  const conflict = isConflictCopy(name)

  if (segments.length === 5 && segments[3] === CONVERSATIONS_DIR) {
    return { kind: 'conv', deviceId, recordId, conflict }
  }
  if (segments.length === 5 && segments[3] === TOMBSTONES_DIR) {
    return { kind: 'tomb', deviceId, recordId, conflict }
  }
  // Messages carry the extra fanout bucket segment.
  if (segments.length === 6 && segments[3] === MESSAGES_DIR) {
    return { kind: 'msg', deviceId, recordId, conflict }
  }
  return null
}

export function relPathKey(segments: string[]): string {
  return segments.join('/')
}
