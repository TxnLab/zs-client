/**
 * Module-level store for the sponsored free-trial's UI status.
 *
 * The status must outlive the ephemeral <FreeTrialCard> (which unmounts the
 * moment the onboarding phase leaves the picker) so that (a) the onboarding
 * provider can render the trial's own "setting up" / "you're all set" screens
 * — keyed on the trial ACTUALLY running, never on a balance heuristic that would
 * misfire for a normal manual deposit — and (b) a decline/error survives the
 * card remount and still shows. A tiny observable read via `useSyncExternalStore`.
 */
import type { SponsorDeclineReason } from '../funding/sponsor-server'

export type TrialStatus =
  | { kind: 'idle' }
  | { kind: 'granting' }
  | { kind: 'provisioning' }
  | { kind: 'ready' }
  | { kind: 'declined'; reason: SponsorDeclineReason }
  | { kind: 'error'; message: string }

const IDLE: TrialStatus = { kind: 'idle' }
let current: TrialStatus = IDLE
const listeners = new Set<() => void>()

export function setTrialStatus(status: TrialStatus): void {
  current = status
  for (const listener of listeners) listener()
}

export function getTrialStatus(): TrialStatus {
  return current
}

/** SSR/initial snapshot — the store is client-only, so servers see idle. */
export function getTrialStatusServer(): TrialStatus {
  return IDLE
}

export function subscribeTrialStatus(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}
