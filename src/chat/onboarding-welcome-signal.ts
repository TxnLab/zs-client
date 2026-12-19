// One-shot, in-memory latch that auto-opens the onboarding modal exactly once:
// the very first time a brand-new identity lands in the authed app, right after
// it's created. The "Create new identity" flow sets it (next to the 'pending'
// flag write); <OnboardingProvider> consumes it once, when its credentialId
// resolves, to pop the welcome modal a single time. From then on the resting
// state is the composer's "Add funds" card — the modal is only a deliberate,
// user-initiated overlay.
//
// Why a sticky module latch and not a DOM event (cf. ./composer-focus-signal,
// ./funding-open-signal): the create flow sets this BEFORE coldStart, and the
// provider mounts DURING coldStart — so a fire-and-forget event would be
// dispatched before the provider could subscribe and would be lost (the same
// mount-after-write race the 'pending' flag write in routes/login.tsx guards
// against). A latch survives that gap. It's in-memory, so it naturally
// evaporates on refresh: a returning unfunded account sees only the card.

let pendingWelcomeCredentialId: string | null = null

/** Mark that the given just-created credential should get the one-time welcome. */
export function requestOnboardingWelcome(credentialId: string): void {
  pendingWelcomeCredentialId = credentialId
}

/**
 * Returns true exactly once for the credential the welcome was requested for,
 * clearing the latch. Returns false for everyone else (returning users,
 * migrated/$0 accounts), so they never get the modal popped in their face.
 */
export function consumeOnboardingWelcome(credentialId: string | null | undefined): boolean {
  if (credentialId != null && pendingWelcomeCredentialId === credentialId) {
    pendingWelcomeCredentialId = null
    return true
  }
  return false
}
