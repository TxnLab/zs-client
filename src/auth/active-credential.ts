// Module-level register of the currently-active credentialId (hex) for the
// unlocked profile. Populated by SessionProvider on coldStart/warmStart and
// cleared on logout / lock. Lives outside React because the consumers — the
// per-profile localStorage settings modules (inactivity-duration,
// inactivity-posture, image-tool-budget) — are synchronously read from
// non-React paths (the stream pipeline, the watchdog onRevoke branch,
// dispatch-candidates), mirroring how session-tx-context exposes the active
// payer outside React.
//
// Reads pre-unlock return null; the per-credential storage modules fall back
// to their unkeyed legacy key in that case (which is also the path tests
// take when no profile is set).
//
// A custom event fires on every change so subscribers can re-read for the
// new credential (e.g. SessionProvider re-pushing the inactivity threshold
// to the running ActivityTracker when a different profile unlocks within
// the same tab lifetime).

export const ACTIVE_CREDENTIAL_CHANGE_EVENT = 'zs:active-credential-changed'

let activeCredentialId: string | null = null

export function getActiveCredentialId(): string | null {
  return activeCredentialId
}

export function setActiveCredentialId(credentialId: string | null): void {
  if (activeCredentialId === credentialId) return
  activeCredentialId = credentialId
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new Event(ACTIVE_CREDENTIAL_CHANGE_EVENT))
  }
}
