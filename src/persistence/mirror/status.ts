// Observable mirror status, for the Settings surface.
//
// A plain external store rather than Redux: the mirror runs outside the
// conversation slice's lifecycle (it must keep working while the chat state
// is mid-stream, and it must not re-render the chat when a poll finds
// nothing), and `useSyncExternalStore` is the smaller seam.

import type { MirrorBackendKind } from './backend.ts'
import type { MirrorUnsupportedReason } from './capability.ts'
import type { SyncProvider } from './provider-detect.ts'

export type MirrorPhase =
  /** Neither transport can run here. On a real browser, never. */
  | 'unsupported'
  /** Supported, but nothing connected. */
  | 'idle'
  /** Picker open / permission being granted. */
  | 'connecting'
  /** First pass over an existing archive; can be thousands of files. */
  | 'seeding'
  /** Steady state. */
  | 'active'
  /** Something is wrong and the user has to act, or wait. Chat is unaffected. */
  | 'paused'

export type MirrorPausedReason =
  /** Another tab holds the target; exactly one tab may write to it. */
  | 'another-tab'
  /** Handle came back in `prompt` after a browser restart — needs a gesture. */
  | 'permission-lapsed'
  /**
   * The target isn't there. Drive unplugged, folder deleted, cloud client not
   * running — or, on a bucket, a name that no longer resolves. The copy is
   * chosen from `backend`, which is why one reason serves both.
   */
  | 'folder-unreachable'
  | 'folder-full'
  /**
   * The request never left the browser. Bucket-only, and its own reason rather
   * than an `error` because CORS is *the* failure mode of that transport and
   * the fix is a bucket policy, not a retry. See `s3ErrorKind`.
   */
  | 'bucket-blocked'
  /**
   * Signed-request clock drift. Bucket-only. Distinct from `permission-lapsed`
   * because it answers 403 while having nothing to do with the credentials —
   * telling the user their keys are wrong sends them to regenerate keys that
   * were fine.
   */
  | 'clock-skew'
  | 'error'

export interface MirrorStatus {
  phase: MirrorPhase
  /**
   * Whether a folder is actually connected.
   *
   * Deliberately NOT derived from the phase. `paused` says "something is
   * wrong", which is also where a *failed connection attempt* lands — so
   * inferring connection from the phase makes a folder that was never
   * connected render as one that is, complete with a folder name and status
   * lines about syncing it.
   */
  connected?: boolean
  /**
   * Which transport is connected.
   *
   * The UI switches nearly every line of copy on this — a folder can be
   * reconnected and a bucket cannot, a folder has a sync provider behind it and
   * a bucket is the provider — so it is part of the status rather than
   * something the control re-derives.
   */
  backend?: MirrorBackendKind
  unsupportedReason?: MirrorUnsupportedReason
  pausedReason?: MirrorPausedReason
  /** The connected target's name: a folder's leaf name, or `bucket/prefix`. */
  targetName?: string
  provider?: SyncProvider
  providerConfidence?: 'marker' | 'name' | 'none'
  /** Epoch ms of the last completed pass, successful or not. */
  lastCheckedAt?: number
  /** Populated during `seeding`. */
  progress?: { done: number; total: number }
  /**
   * How many records this device has published to the folder.
   *
   * Surfaced so "it synced nothing" is visible rather than being reported as
   * "Up to date" — which is what an empty folder looked like when the seeding
   * pass silently bailed out.
   */
  mirrored?: { conversations: number; messages: number }
  /** Last error's name, never its message — messages can carry paths. */
  errorName?: string
}

let current: MirrorStatus = { phase: 'idle' }
const listeners = new Set<() => void>()

export function getMirrorStatus(): MirrorStatus {
  return current
}

/**
 * Equal for our purposes: identical, or two flat objects with identical
 * entries.
 *
 * One level deep is enough because the only object-valued fields here —
 * `progress` and `mirrored` — are flat counter pairs, rebuilt fresh on every
 * pass and therefore never reference-equal. A future field holding a NESTED
 * object would compare unequal every time and re-publish on every pass, which
 * is the safe direction to be wrong in: extra renders, never a stale one.
 */
function sameValue(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false
  const left = a as Record<string, unknown>
  const right = b as Record<string, unknown>
  const keys = new Set([...Object.keys(left), ...Object.keys(right)])
  for (const key of keys) if (left[key] !== right[key]) return false
  return true
}

export function setMirrorStatus(next: Partial<MirrorStatus>): void {
  const merged = { ...current, ...next }
  // Reference equality is the subscription's change signal, so avoid
  // publishing a new object when nothing actually moved.
  //
  // Compared over the KEYS PRESENT rather than a hand-written list of fields.
  // The hand-written form was a trap with no failure mode: a field added to
  // `MirrorStatus` and forgotten here simply stopped notifying subscribers, so
  // the control rendered stale with no error anywhere to find.
  const keys = new Set([...Object.keys(current), ...Object.keys(merged)]) as Set<keyof MirrorStatus>
  let changed = false
  for (const key of keys) {
    if (!sameValue(current[key], merged[key])) {
      changed = true
      break
    }
  }
  if (!changed) return
  current = merged
  for (const listener of listeners) listener()
}

export function resetMirrorStatus(phase: MirrorPhase = 'idle'): void {
  current = { phase }
  for (const listener of listeners) listener()
}

export function subscribeMirrorStatus(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}
