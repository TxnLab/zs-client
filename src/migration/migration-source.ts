/**
 * Module-level stash for the SOURCE account's credentialId on the deliberate
 * `/migrate` path. The Settings → "Move to a new account" entry captures the
 * current account's credentialId, signs out, then navigates to `/migrate`
 * (the route bounces authenticated sessions, and minting B needs the primary
 * slot free — so the move runs logged-out). `/migrate` reads this to scope
 * the fresh assertion to that exact credential (honoring the
 * assertion-scoping invariant) and to target A's IDB + settings downstream.
 *
 * Lives in a non-code-split module with get/set accessors — same reasoning as
 * route-gate.ts's `isRecoveryInFlight`: TanStack Start code-splits routes, so
 * a value set in one chunk (the Settings modal) must survive into another (the
 * /migrate route) via a shared module singleton, not React context.
 *
 * Best-effort: a direct visit to `/migrate` (no stash) falls back to the
 * discoverable-credentials picker, which is still a valid source selection.
 *
 */

let sourceCredentialId: string | null = null

export function setMigrationSourceCredentialId(credentialId: string | null): void {
  sourceCredentialId = credentialId
}

export function takeMigrationSourceCredentialId(): string | null {
  // One-shot read: clear after taking so a later unrelated /migrate visit
  // doesn't reuse a stale credentialId from a previous, abandoned attempt.
  const value = sourceCredentialId
  sourceCredentialId = null
  return value
}
