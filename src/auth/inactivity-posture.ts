// Inactivity posture flag for the watchdog revocation path.
//
// 'lock'   — default. Watchdog clears the worker rootKey + slice cleartext
//            but leaves the IDB warm record on disk so the lock panel can
//            offer a passkey unlock without a fresh cold-start.
// 'logout' — privacy-conscious elevation. Watchdog additionally deletes
//            the IDB record (matching the explicit-logout sequence) so the
//            locked window has a smaller at-rest surface; user is bounced
//            to /login on the next render.
//
// Per-profile (credentialId-keyed) when a profile is active —
// `hayai:inactivityPosture:<credentialId>`. Pre-unlock / tests fall
// through to the unkeyed legacy key, which also serves as the first-read
// fallback for existing testers so their pre-deploy value migrates keyed
// on next read. String union (not boolean) so a third posture can land
// without a migration.

import { readKeyedSetting, writeKeyedSetting } from './keyed-localstorage'

export type InactivityPosture = 'lock' | 'logout'

const STORAGE_KEY = 'hayai:inactivityPosture'
// Re-exported so the Path 2 settings re-key can copy this per-profile value
// A→B without hardcoding the base key. See ./settings-rekey.ts.
export const INACTIVITY_POSTURE_STORAGE_KEY = STORAGE_KEY
const DEFAULT_POSTURE: InactivityPosture = 'lock'

export function getInactivityPosture(credentialId?: string): InactivityPosture {
  const raw = readKeyedSetting(STORAGE_KEY, credentialId)
  return raw === 'logout' ? 'logout' : DEFAULT_POSTURE
}

export function setInactivityPosture(posture: InactivityPosture, credentialId?: string): void {
  writeKeyedSetting(STORAGE_KEY, posture, credentialId)
}
