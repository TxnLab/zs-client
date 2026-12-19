import type { ConnectionStringFailure } from '../persistence/mirror/backends/s3/connection-string'
import { providerLabel } from '../persistence/mirror/provider-detect'
import type { MirrorStatus } from '../persistence/mirror/status'

// The sentences the sync control says about a connected target.
//
// Split out of the controls themselves because both transports share the status
// object but almost none of the wording: "reconnect this folder" and "check the
// bucket's CORS rule" are different instructions, and a folder that is
// unreachable is a drive or a sync client while a bucket that is unreachable is
// a network or a name. One reason code, two vocabularies — so the switch is on
// `status.backend` and it is here rather than duplicated in each control.

export function plural(n: number, word: string): string {
  return `${n.toLocaleString()} ${word}${n === 1 ? '' : 's'}`
}

/**
 * Why a pasted or scanned connection string was not usable.
 *
 * Here rather than in either control because two of them consume it — the setup
 * form's paste field and the `/sync` handoff route — and because the four cases
 * are four different user actions: put the right thing on the clipboard, update
 * this device, get a fresh string, and check the sending device's settings.
 * Collapsing them into "that didn't work" would leave every one of them with
 * nothing to try.
 */
export function connectionStringFailureCopy(reason: ConnectionStringFailure): string {
  switch (reason) {
    case 'newer-version':
      return 'That string was made by a newer version of this app. Update this device, then try again.'
    case 'malformed':
      return 'That looks like a connection string but it is damaged — most likely part of it was cut off in transit. Copy the whole thing and try again.'
    case 'incomplete':
      return 'That connection string is missing something it needs. Generate a fresh one on the device that is already syncing.'
    default:
      return 'That is not a connection string. Copy it from Settings → Storage on a device that is already syncing.'
  }
}

export function formatTime(at: number | undefined): string {
  if (!at) return ''
  return new Date(at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
}

export function pausedCopy(status: MirrorStatus): string {
  const bucket = status.backend === 's3'
  switch (status.pausedReason) {
    case 'permission-lapsed':
      if (bucket) {
        return status.connected
          ? 'The bucket is refusing these credentials. They may have been revoked, or had their permissions narrowed.'
          : 'The bucket refused those credentials, so nothing was connected.'
      }
      return status.connected
        ? 'This browser needs your permission again before it can reach the folder. Browsers drop folder access when they restart.'
        : 'Access to that folder wasn’t granted, so nothing was connected.'
    case 'folder-unreachable':
      return bucket
        ? 'The bucket isn’t answering right now. That is usually the network, or a service having a moment — nothing was lost, and this browser will keep trying.'
        : 'The folder isn’t reachable right now — it may be on a drive that’s disconnected, or its sync app may not be running.'
    case 'folder-full':
      return bucket
        ? 'The bucket is out of space, so new chats couldn’t be saved to it.'
        : 'The folder is full, so new chats couldn’t be saved to it.'
    case 'bucket-blocked':
      // The one failure a browser is not permitted to describe: a CORS refusal
      // reaches JavaScript as a bare TypeError with no status and no body. If
      // this said "couldn't reach the bucket", every user would go and check
      // their network instead of the one setting that is actually wrong.
      return 'The browser refused to send the request. That is almost always the bucket’s CORS rule — it has to allow this app’s address.'
    case 'clock-skew':
      return 'This device’s clock is more than 15 minutes off, and signed requests are rejected for that alone. Correct the clock and syncing resumes; the credentials are fine.'
    case 'another-tab':
      return 'Another tab of this app is handling the sync, so this one isn’t. Close the other tab, or use it instead.'
    default:
      // The least-understood failure used to get the most soothing copy, which
      // told the user nothing and implied everything was fine. Say what is
      // actually known instead, including the error name when we have one.
      return status.errorName
        ? `Couldn’t reach ${bucket ? 'the bucket' : 'the folder'} (${status.errorName}). Nothing was lost — this browser will try again.`
        : `Couldn’t reach ${bucket ? 'the bucket' : 'the folder'}. Nothing was lost — this browser will try again.`
  }
}

/**
 * The provider caveat, and only for a folder.
 *
 * It answers "will this folder carry chats onward", which is a different
 * question from whether we can write to it — and a question a bucket does not
 * have, since the bucket IS the thing carrying them. Only meaningful while sync
 * is running: beside a paused notice it reads as a contradiction, one line
 * saying chats are being saved here while the other says they are not.
 */
export function providerCopy(status: MirrorStatus): string | null {
  if (status.backend === 's3') return null
  if (status.provider && status.provider !== 'unknown' && status.providerConfidence !== 'none') {
    const label = providerLabel(status.provider)
    return status.providerConfidence === 'marker'
      ? `Looks like ${label} — your other computers should pick these up.`
      : `Looks like ${label}, going by the folder name.`
  }
  // Deliberately not "this won't sync": markers only exist at a provider's
  // root, and picking a subfolder (`Dropbox/Notes`) is the common case, so
  // plenty of correctly-syncing folders land here. Kept short — it is a
  // caveat, not a status line.
  return 'If this folder isn’t synced, these chats stay on this computer.'
}

/**
 * Says how much is actually in the target, not just that a pass finished.
 *
 * "Up to date" was displayed even when the seeding pass had bailed out and
 * written nothing at all, which is precisely the case a user needs to see.
 */
export function syncedCopy(status: MirrorStatus): string {
  const checked = status.lastCheckedAt ? ` · checked ${formatTime(status.lastCheckedAt)}` : ''
  if (!status.mirrored) return `Up to date${checked}`
  const { conversations, messages } = status.mirrored
  if (conversations === 0 && messages === 0) {
    return `Nothing saved ${status.backend === 's3' ? 'to this bucket' : 'to this folder'} yet${checked}`
  }
  return `${plural(conversations, 'chat')} · ${plural(messages, 'message')}${checked}`
}
