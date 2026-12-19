/**
 * Inactivity tracker + threshold-gated revocation watchdog.
 *
 * - Listens for mousemove (throttled to ~1/s), keydown, and touchstart; does
 *   NOT reset on `visibilitychange` so hidden-to-visible re-entry is gated.
 * - Writes `lastActivityAt` into the IDB record every ~30s and on `pagehide`.
 * - Owner tab runs a 30s watchdog: if `now - lastActivityAt > threshold`,
 *   triggers the supplied `onRevoke` callback. The callback owns the
 *   revocation policy — under the lock-by-default posture
 *   it clears the worker
 *   rootKey and dispatches the slice broadcast but leaves the IDB record on
 *   disk so the lock panel can reach itself.
 *
 * Ownership election is simplest-cheapest: each tab starts as non-owner,
 * calls `claimOwnership()` once on successful session load, and the first
 * claimant wins via a `BroadcastChannel`. On `pagehide`/`beforeunload` the
 * owner relinquishes so another tab can take over. A tab that follows a
 * session another tab loaded calls `watchCredential()` instead, which binds
 * the credential and claims nothing.
 */

import { updateLastActivity, getSession } from './idb'
import type { Logger } from './session-client'

const OWNERSHIP_CHANNEL = 'prf-session-key-ownership'
const PERSIST_INTERVAL_MS = 30_000
const WATCHDOG_INTERVAL_MS = 1_000
const ACTIVITY_THROTTLE_MS = 1000

export interface ActivityTracker {
  getThresholdMs(): number
  setThresholdMs(ms: number): void
  getLastActivity(): number
  recordActivity(): void
  /**
   * Claim ownership of the persist/watchdog responsibility for `credentialId`.
   * The credentialId scopes every IDB write/read this tracker performs —
   * per-credential keying lives in src/auth/idb.ts. The session provider
   * passes the credential just-loaded into the worker's primary slot.
   */
  claimOwnership(credentialId: string): void
  /**
   * Bind the credential to watch if ownership later comes to this tab, without
   * claiming it. For a tab that picked up a session another tab loaded: that
   * tab owns the watchdog, and a claim here would take it away and stop its
   * activity counting.
   */
  watchCredential(credentialId: string): void
  releaseOwnership(): void
  isOwner(): boolean
  stop(): void
}

export interface ActivityEvents {
  onRevoke: () => void | Promise<void>
  onOwnershipChange?: (isOwner: boolean) => void
}

const NOOP_LOGGER: Logger = {
  warn: () => {},
  error: () => {},
}

export function createActivityTracker(
  initialThresholdMs: number,
  events: ActivityEvents,
  logger: Logger = NOOP_LOGGER,
): ActivityTracker {
  let thresholdMs = initialThresholdMs
  let lastActivity = Date.now()
  let lastMoveHandled = 0
  let owner = false
  // A completed inactivity revoke is terminal until new key material lands.
  // Deliberately NOT re-armed by recordActivity: under the default 'lock'
  // posture onRevoke leaves `owner` and `credentialId` bound, and these
  // listeners stay attached, so a mousemove on the lock panel would otherwise
  // re-arm the watchdog and schedule a second full teardown of an already-
  // locked session. Only claimOwnership (which the provider calls after every
  // successful client.load) and a peer's release re-arm it.
  let revoked = false
  let revokePending = false
  // Changes whenever ownership leaves this tab — claimOwnership, releaseOwnership,
  // a peer's claim over the channel, or stop(). Async watchdog work captures this
  // value so a teardown, re-claim, or handoff that happens while it is awaiting IDB
  // cannot revoke the replacement session off a read taken before the change.
  let ownershipEpoch = 0
  // Set by claimOwnership(credentialId) or watchCredential(credentialId).
  // Required for every IDB write and the watchdog read — without a
  // credentialId there is no record to update or watch. Stays null between
  // session.clear() and the next of those, so post-clear ticks skip writes
  // naturally.
  let credentialId: string | null = null
  const tabId = Math.random().toString(36).slice(2)

  const bc = new BroadcastChannel(OWNERSHIP_CHANNEL)
  bc.onmessage = (ev) => {
    const msg = ev.data
    if (msg?.type === 'claim' && msg.tabId !== tabId) {
      // Another tab is claiming ownership. If we're already owner and its
      // claim came after ours, yield. Bump the epoch on the way out: a
      // claim+release pair can both land while a tick is awaiting IDB, and
      // `owner` is true again by the time it resumes, so the epoch is the only
      // thing left that distinguishes the pre-handoff read from a current one.
      if (owner) {
        owner = false
        ownershipEpoch++
        events.onOwnershipChange?.(false)
      }
    }
    if (msg?.type === 'release' && msg.tabId !== tabId) {
      // Previous owner is leaving — re-claim if we were holding off.
      if (!owner) {
        // A peer may have loaded a fresh key after this tab's previous
        // inactivity revoke. Re-arm the watchdog when ownership returns.
        // Deliberately no epoch bump here: reaching this branch requires
        // !owner, which for an in-flight tick means the peer's `claim` already
        // bumped it. Adding a second bump would be untestable dead defence.
        revoked = false
        owner = true
        bc.postMessage({ type: 'claim', tabId })
        events.onOwnershipChange?.(true)
      }
    }
  }

  function recordActivity() {
    lastActivity = Date.now()
  }

  function onMouseMove() {
    const now = Date.now()
    if (now - lastMoveHandled < ACTIVITY_THROTTLE_MS) return
    lastMoveHandled = now
    recordActivity()
  }

  window.addEventListener('mousemove', onMouseMove, { passive: true })
  window.addEventListener('keydown', recordActivity, { passive: true })
  window.addEventListener('touchstart', recordActivity, { passive: true })

  const onPageHide = () => {
    if (owner) {
      bc.postMessage({ type: 'release', tabId })
      // Persist last-known activity synchronously-ish before teardown.
      if (credentialId) updateLastActivity(credentialId, lastActivity).catch(() => {})
    }
  }
  window.addEventListener('pagehide', onPageHide)
  window.addEventListener('beforeunload', onPageHide)

  const persistInterval = setInterval(() => {
    if (owner && credentialId) {
      updateLastActivity(credentialId, lastActivity).catch(() => {})
    }
  }, PERSIST_INTERVAL_MS)

  const watchdogInterval = setInterval(async () => {
    if (!owner || !credentialId || revoked || revokePending) return
    revokePending = true
    const watchedCredentialId = credentialId
    const watchedEpoch = ownershipEpoch
    try {
      const record = await getSession(watchedCredentialId)
      if (!record) return
      if (
        !owner ||
        credentialId !== watchedCredentialId ||
        ownershipEpoch !== watchedEpoch ||
        revoked
      ) {
        return
      }
      const effectiveLast = Math.max(lastActivity, record.lastActivityAt)
      if (Date.now() - effectiveLast > thresholdMs) {
        // Mark this idle period revoked before teardown. The callback may
        // synchronously release and re-claim ownership; writing revoked after
        // that await would overwrite the re-claim's fresh state.
        revoked = true
        try {
          await events.onRevoke()
        } catch (err) {
          // A failed revoke remains retryable, unless the callback already
          // rebound ownership to a new epoch/session.
          if (credentialId === watchedCredentialId && ownershipEpoch === watchedEpoch) {
            revoked = false
          }
          throw err
        }
      }
    } catch (err) {
      logger.warn('watchdog tick failed', err)
    } finally {
      revokePending = false
    }
  }, WATCHDOG_INTERVAL_MS)

  return {
    getThresholdMs: () => thresholdMs,
    setThresholdMs: (ms) => {
      thresholdMs = ms
    },
    getLastActivity: () => lastActivity,
    recordActivity,
    claimOwnership: (id: string) => {
      // Always (re)bind the credentialId — coldStart / warmStart can
      // re-call this after a clear when a different profile is loaded.
      revoked = false
      credentialId = id
      ownershipEpoch++
      if (owner) return
      owner = true
      bc.postMessage({ type: 'claim', tabId })
      events.onOwnershipChange?.(true)
    },
    watchCredential: (id: string) => {
      // Binds and nothing else. It must not clear `revoked` as claimOwnership
      // does: a tab that ran the last inactivity lock is still the owner until
      // the unlocking tab's claim arrives, and re-armed it would measure the
      // new session against its own idle clock and lock it at once. The
      // release handler re-arms if ownership really comes back here.
      credentialId = id
    },
    releaseOwnership: () => {
      credentialId = null
      ownershipEpoch++
      if (!owner) return
      owner = false
      bc.postMessage({ type: 'release', tabId })
      events.onOwnershipChange?.(false)
    },
    isOwner: () => owner,
    stop: () => {
      // Invalidate any tick already awaiting IDB — clearInterval cannot recall
      // one, and firing onRevoke into a torn-down provider is exactly what the
      // epoch guard exists to prevent.
      ownershipEpoch++
      clearInterval(persistInterval)
      clearInterval(watchdogInterval)
      window.removeEventListener('mousemove', onMouseMove)
      window.removeEventListener('keydown', recordActivity)
      window.removeEventListener('touchstart', recordActivity)
      window.removeEventListener('pagehide', onPageHide)
      window.removeEventListener('beforeunload', onPageHide)
      bc.close()
    },
  }
}
