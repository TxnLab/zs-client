// Per-credential first-run onboarding flag. 'pending' is written exactly
// once, by the Home page's "Create new identity" flow after the
// registration cold-start succeeds — so only brand-new identities ever see
// the getting-started card. Returning users (warmStart, recovery, a second
// device) have no entry, which reads as 'done'.
//
// Keyed by credentialId (hex) following the multi-profile settings
// convention (see ../auth/active-credential.ts): two profiles on one
// browser must not share onboarding state. No legacy unkeyed fallback —
// the feature postdates multi-profile partitioning.
//
// localStorage (not the IDB warm record) is deliberate: the flag is
// device-local UX state, not session material, and it must survive the
// logout/lock paths that delete the IDB record — a user who registers,
// gets logged out by the inactivity watchdog, and unlocks again should
// still be walked through funding.

export type OnboardingStatus = 'pending' | 'done'

const KEY_PREFIX = 'hayai:onboarding:'

// Same-tab notification that a flag was written. The `storage` event only
// fires in OTHER tabs, so a same-tab writer (the "Create new identity"
// flow writing 'pending' just after <OnboardingProvider> has already mounted)
// needs an explicit nudge to re-read. <OnboardingProvider> (../onboarding/
// onboarding-context) listens for this alongside the cross-tab `storage`
// event. Same module-event pattern as ./funding-open-signal.ts.
export const ONBOARDING_STATUS_EVENT = 'zs:onboarding-status'

function notifyStatusChange(): void {
  if (typeof window === 'undefined') return
  window.dispatchEvent(new Event(ONBOARDING_STATUS_EVENT))
}

function storageKey(credentialId: string): string {
  return `${KEY_PREFIX}${credentialId}`
}

export function markOnboardingPending(credentialId: string): void {
  if (typeof window === 'undefined') return
  try {
    window.localStorage.setItem(storageKey(credentialId), 'pending')
    notifyStatusChange()
  } catch {
    // localStorage can be disabled — non-fatal; the user just won't see
    // the getting-started card.
  }
}

export function completeOnboarding(credentialId: string | null | undefined): void {
  if (typeof window === 'undefined' || credentialId == null) return
  try {
    window.localStorage.setItem(storageKey(credentialId), 'done')
    // Deliberately NOT notifying: completion persists 'done' to survive
    // navigation, but <OnboardingProvider> keeps its in-memory 'pending' so
    // it can render the success state ("you're funded — start chatting")
    // until the user clicks through. A same-tab re-read here would yank the
    // flow mid-celebration. The provider owns its own dismissal afterward.
  } catch {
    // Non-fatal — worst case the flow re-renders next visit.
  }
}

/**
 * Read the onboarding status for a credential. `null` means "no entry" —
 * an identity that predates the feature, was registered on another
 * device, or was never marked — and callers treat it the same as 'done'.
 */
export function readOnboardingStatus(
  credentialId: string | null | undefined,
): OnboardingStatus | null {
  if (typeof window === 'undefined' || credentialId == null) return null
  try {
    const raw = window.localStorage.getItem(storageKey(credentialId))
    return raw === 'pending' || raw === 'done' ? raw : null
  } catch {
    return null
  }
}
