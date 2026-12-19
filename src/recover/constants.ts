/**
 * Shared content + state mapping for the `/recover` guided journey. The route
 * (`recover.tsx`) owns the real state machine and all worker/sweep calls; these
 * are presentation-only constants and helpers consumed by the rail and screens.
 */
import {
  ArrowLeftRight,
  CheckCircle2,
  Fingerprint,
  KeyRound,
  ShieldCheck,
  type LucideIcon,
} from 'lucide-react'

/**
 * Header copy follows the user's INTENT, set by which route they're on. The
 * `/recover` route (from "Lost your passkey?") renders recovery copy; the
 * dedicated `/migrate` route (from Settings → "Move to a new account") renders
 * migration copy. Only the eyebrow, title, and subline swap; the shared
 * journey body is identical.
 */
export type RecoveryIntent = 'recovery' | 'migration'

export const HEADERS: Record<
  RecoveryIntent,
  {
    eyebrow: string
    /**
     * Two-line lead-in shown beside the desktop step timeline. The whole intent
     * header (eyebrow + title + sub) is desktop-only — below lg the timeline is
     * gone and every step leads with its own task heading, so the intro is
     * dropped for a consistent, compact layout.
     */
    title: [string, string]
    sub: string
  }
> = {
  recovery: {
    eyebrow: 'Account recovery',
    title: ["Here's exactly", 'what happens.'],
    sub: 'Bring your account onto a brand-new passkey on this device — four steps, about a minute.',
  },
  migration: {
    eyebrow: 'Account migration',
    title: ['Move your account', 'to a new key.'],
    // Scoped to the in-session rotation case: you can still use this passkey
    // here, and you're deliberately replacing it. (Moving to a device or
    // platform that CAN'T use your passkey is the recovery-phrase path on
    // /recover.)
    sub: 'Changing passkey managers on this device, or retiring a recovery phrase you no longer trust? Carry your whole account across — same secure steps.',
  },
}

export interface JourneyStep {
  icon: LucideIcon
  title: string
  description: string
}

// Steps 2–4 are identical across both routes; only step 1 differs by how the
// source key is acquired — a pasted phrase (`/recover`) vs a fresh assertion
// against the source's own passkey (`/migrate`).
const STEP_1_BY_MODE: Record<'phrase' | 'assertion', JourneyStep> = {
  phrase: {
    icon: KeyRound,
    title: 'Verify your phrase',
    description: 'Type or paste 24 words. Checked on this device — never sent anywhere.',
  },
  assertion: {
    // Distinct from step 2's Fingerprint (create a passkey): step 1 verifies
    // the EXISTING account. Title mirrors the AssertionEntryScreen heading
    // ("Confirm your current account") so the rail and main area line up.
    icon: ShieldCheck,
    title: 'Confirm your current account',
    description: 'Verify the account you’re moving from with its passkey on this device.',
  },
}

const STEPS_TAIL: readonly JourneyStep[] = [
  {
    icon: Fingerprint,
    title: 'Create a new passkey',
    description: 'A fresh key is minted on this device to hold the account.',
  },
  {
    icon: ArrowLeftRight,
    title: 'Move funds & history',
    description: 'An atomic transaction moves every asset; your chats follow to the new account.',
  },
  {
    icon: CheckCircle2,
    title: 'Back in control',
    description: "The old account closes. Save a fresh phrase and you're done.",
  },
]

export function stepsForMode(mode: 'phrase' | 'assertion'): readonly JourneyStep[] {
  return [STEP_1_BY_MODE[mode], ...STEPS_TAIL]
}

// Back-compat default (phrase mode) for any consumer that imports the static
// list; the rail now takes a mode-aware list via `stepsForMode`.
export const STEPS: readonly JourneyStep[] = stepsForMode('phrase')

/** How far along the rail timeline a given route phase sits. */
export interface RailState {
  /** Index of the step currently being worked (0–3). */
  active: number
  /** Number of leading steps fully completed. */
  done: number
}

/**
 * Phase → rail state. Mirrors the `MovePhase` union in
 * `src/migration/use-account-move.ts`: `enter-source/loading/empty/preview`
 * sit on step 1; `minting` completes step 1; `sweeping`/`carrying`/`error`
 * complete steps 1–2; `done` completes everything. The legacy
 * `enter-phrase`/`minting-passkey` keys are retained as aliases for safety.
 */
export const RAIL_STATE: Record<string, RailState> = {
  'enter-source': { active: 0, done: 0 },
  'enter-phrase': { active: 0, done: 0 },
  'loading-source': { active: 0, done: 0 },
  empty: { active: 0, done: 0 },
  preview: { active: 0, done: 0 },
  minting: { active: 1, done: 1 },
  'minting-passkey': { active: 1, done: 1 },
  sweeping: { active: 2, done: 2 },
  carrying: { active: 2, done: 2 },
  done: { active: 3, done: 4 },
  error: { active: 2, done: 2 },
}

/** `RCVR3K7Q…HK4QA`-style truncation for status/result lines. */
export function shortAddress(address: string): string {
  if (address.length <= 16) return address
  return `${address.slice(0, 8)}…${address.slice(-6)}`
}
