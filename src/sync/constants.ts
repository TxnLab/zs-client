/**
 * Content and rail-state mapping for the `/sync` wizard. Presentation-only —
 * the flow machine lives in `use-sync-flow.ts` and every engine call is made
 * by the screens. Modelled on `src/recover/constants.ts`.
 */
import {
  ClipboardPaste,
  Cloud,
  FolderOpen,
  Globe,
  KeyRound,
  List,
  Plug,
  ShieldCheck,
  Smartphone,
  Terminal,
} from 'lucide-react'

import type { RailState, RailStep } from '@/components/step-rail'

/**
 * Which way the user is connecting this device — or, for the two `repair-`
 * lanes, putting an existing connection back in order.
 *
 * A repair is deliberately its OWN lane rather than a re-entry into the middle
 * of `bucket`. Landing on the bucket lane's Console step to fix a CORS rule put
 * the user inside a first-time setup: a checklist headed "Create a bucket
 * named zs-…" for a bucket they already own and are syncing to, a six-beat rail
 * promising four steps they had taken months ago, and a Back chevron that
 * walked further INTO the setup rather than out of it. The instructions were
 * right for someone starting; the user was not starting.
 *
 * Two beats each: the one thing that is broken, then the checks that say it is
 * not any more.
 */
export type SyncLane = 'device2' | 'folder' | 'bucket' | 'repair-keys' | 'repair-cors'

/** The lanes that mend an existing connection rather than making a new one. */
export function isRepairLane(lane: SyncLane | null): boolean {
  return lane === 'repair-keys' || lane === 'repair-cors'
}

export type SyncStepId =
  | 'choose'
  | 'paste'
  | 'folder'
  | 'provider'
  | 'console'
  | 'cors'
  | 'keys'
  | 'checks'
  | 'connect'
  | 'done'

export const SYNC_STEPS: Record<SyncStepId, RailStep> = {
  choose: {
    icon: List,
    title: 'Choose',
    description: 'Another device, a synced folder, or a bucket you own.',
  },
  paste: {
    icon: ClipboardPaste,
    title: 'Paste',
    description: 'The string from Settings → Storage on the other device.',
  },
  folder: {
    icon: FolderOpen,
    title: 'Folder',
    description: 'Pick the folder your sync app already watches.',
  },
  provider: {
    icon: Cloud,
    title: 'Provider',
    description: 'Pick who hosts the bucket. Endpoint and region are set for you.',
  },
  console: {
    icon: Terminal,
    title: 'Console',
    description: "A short checklist in the provider's console — or one terminal command.",
  },
  // The CORS rule on its own, without the bucket and key rows that surround it
  // during setup. Both are already done by the time anything can be repaired.
  cors: {
    icon: Globe,
    title: 'CORS rule',
    description: 'The one rule that decides whether this browser may write.',
  },
  keys: {
    icon: KeyRound,
    title: 'Keys',
    description: 'Paste the two keys.',
  },
  checks: {
    icon: ShieldCheck,
    title: 'Checks',
    description: 'Five checks. Passing them is connecting.',
  },
  // Only ever rendered in the pre-choice outline below, as the middle beat of
  // a three-step shape that stands in for a path not yet picked.
  connect: {
    icon: Plug,
    title: 'Connect',
    description: 'Whatever the option you pick needs.',
  },
  done: {
    icon: Smartphone,
    title: 'Done',
    description: 'Connect your next device with a code.',
  },
}

/**
 * The rail shows the path the user chose, so the step list is per lane.
 *
 * Device 2 has no `Choose` beat, and that is not an oversight: the common way
 * into that lane is a scanned QR, which lands on `paste` having never rendered
 * the choice screen. A rail claiming a completed step the user never saw is
 * worse than a shorter rail.
 */
export const LANE_STEPS: Record<SyncLane, readonly SyncStepId[]> = {
  device2: ['paste', 'checks', 'done'],
  folder: ['choose', 'folder', 'done'],
  bucket: ['choose', 'provider', 'console', 'keys', 'checks', 'done'],
  'repair-keys': ['keys', 'checks'],
  'repair-cors': ['cors', 'checks'],
}

/**
 * Before a lane is picked there is no real list to show, and showing the
 * longest one would promise five steps to a user about to take two. A generic
 * three-beat outline says "there is a shape here" without lying about it.
 */
export const UNCHOSEN_STEPS: readonly SyncStepId[] = ['choose', 'connect', 'done']

export function stepIdsForLane(lane: SyncLane | null): readonly SyncStepId[] {
  return lane === null ? UNCHOSEN_STEPS : LANE_STEPS[lane]
}

export function railStepsForLane(lane: SyncLane | null): readonly RailStep[] {
  return stepIdsForLane(lane).map((id) => SYNC_STEPS[id])
}

/**
 * Where a step sits on its lane's timeline.
 *
 * `done` equals `active` at every step including the last, so the final step
 * renders as the ACTIVE node rather than a completed one — the Done screen is
 * a place the user is standing, not a step they have walked past. Its pulse is
 * suppressed separately (`suppressLastPulse`).
 *
 * A step that does not belong to the lane falls back to the start rather than
 * to −1, which would render every node upcoming and no description at all.
 */
export function railStateFor(lane: SyncLane | null, step: SyncStepId): RailState {
  const index = stepIdsForLane(lane).indexOf(step)
  const active = index < 0 ? 0 : index
  return { active, done: active }
}

export interface SyncRailHeading {
  /** Two lines with a hard break between them. */
  title: [string, string]
  sub: string
}

export const RAIL_HEADINGS: Record<'choose' | SyncLane, SyncRailHeading> = {
  choose: {
    title: ['Same chats,', 'every device.'],
    sub: 'Encrypted copies go to storage you own. Nothing passes through ZeroSignal.',
  },
  device2: {
    title: ['Join your', 'other device.'],
    sub: 'One string carries everything this device needs.',
  },
  folder: {
    title: ['A folder', 'you already sync.'],
    sub: 'Your sync app carries the encrypted files to your other computers.',
  },
  bucket: {
    title: ['A bucket', 'you own.'],
    sub: 'This browser talks to the bucket directly. It sees ciphertext and sizes, never content.',
  },
  // Both name what is being mended, not what is being built. The bucket is not
  // in question on either of these lanes.
  'repair-keys': {
    title: ['Replace', 'the key.'],
    sub: 'The bucket is still yours. This device just needs a key that works for it.',
  },
  'repair-cors': {
    title: ['Fix the', 'CORS rule.'],
    sub: 'The bucket is reachable. Its rule no longer lets this browser write to it.',
  },
}

export function railHeadingFor(lane: SyncLane | null): SyncRailHeading {
  return RAIL_HEADINGS[lane ?? 'choose']
}
