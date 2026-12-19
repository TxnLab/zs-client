// Global per-request budget for the zs image tools
// (`zs_image_generation` / `zs_image_edit`). Lives in the Settings
// modal's "Image tools" section; read by the stream pipeline on every
// encrypted /v1/responses turn.
//
// Why a single global number (not a per-chat chip like ui/): this app's
// posture is "operator advertises → client offers" with minimal per-turn
// affordances. Image tools cost real USDC per image, but the default is a
// modest 1 (see DEFAULT_MAX_IMAGES_PER_REQUEST) so the tools work out of the
// box on capable operators; the user dials it up for more images per turn or
// down to "Off" to suppress them entirely. The value is the max number of
// images EACH enabled image tool may produce over one turn (same max_n the
// proxy folds into the reserve for ui/tui), and the pipeline sizes the reserve
// `max_output_tokens` up by `budget × the chat model's image-tool token
// factor`. 0 ("Off") ⇒ the tools are not offered at all (no extra escrow).
//
// Per-profile (credentialId-keyed) when a profile is active —
// `hayai:maxImagesPerRequest:<credentialId>`. Pre-unlock / tests fall
// through to the unkeyed legacy key, which also serves as the first-read
// fallback for existing testers so their pre-deploy value migrates keyed
// on next read.
//
// Stored as an integer string; out-of-range / garbage falls back to the
// default — same safe-default posture as the inactivity-duration and theme
// modules. A custom event fires on `set` so the active tab re-reads without
// waiting on the cross-tab `storage` event.

import { useEffect, useState } from 'react'
import { ACTIVE_CREDENTIAL_CHANGE_EVENT } from '../auth/active-credential'
import {
  readKeyedSetting,
  storageEventMatches,
  writeKeyedSetting,
} from '../auth/keyed-localstorage'

// Wire `type` strings for the two built-in image tools (proto
// `tools.ToolTypeImageGeneration` / `ToolTypeImageEdit`). The node
// advertises these in /v1/zs/details `builtin_tools[]`; the pipeline
// offers them on the wire only when budgeted + priced.
export const ZS_IMAGE_GENERATION_TOOL = 'zs_image_generation'
export const ZS_IMAGE_EDIT_TOOL = 'zs_image_edit'

export function isZsImageToolType(type: string): boolean {
  return type === ZS_IMAGE_GENERATION_TOOL || type === ZS_IMAGE_EDIT_TOOL
}

// Default ON at 1: image tools are available out of the box on operators that
// advertise + price them. Every request with budget > 0 escrows the image-tool
// cost (max_n × cap on the rate basis) up front (refunded at settlement if
// unused); the cost is bounded to image-tool-capable operators, and "Off" (0)
// opts back out.
export const DEFAULT_MAX_IMAGES_PER_REQUEST = 1

// Presets surfaced by the Settings Select. 0 = "Off"; the rest cap how many
// images each enabled image tool may produce per turn.
export const MAX_IMAGES_PER_REQUEST_PRESETS = [0, 1, 2, 4, 8] as const

// Hard ceiling mirroring the proxy's `maxImageToolBudgetPerRequest`
// (proto/go/zs/dispatch.go) — the node trusts the client to
// pre-size the reserve, so clamp any stored value before it sizes anything.
export const MAX_IMAGES_PER_REQUEST_CAP = 64

const STORAGE_KEY = 'hayai:maxImagesPerRequest'
// Re-exported so the Path 2 settings re-key can copy this per-profile value
// A→B without hardcoding the base key. See src/auth/settings-rekey.ts.
export const IMAGE_TOOL_BUDGET_STORAGE_KEY = STORAGE_KEY
const CHANGE_EVENT = 'zs:max-images-per-request-changed'

export function getMaxImagesPerRequest(credentialId?: string): number {
  const raw = readKeyedSetting(STORAGE_KEY, credentialId)
  if (raw === null) return DEFAULT_MAX_IMAGES_PER_REQUEST
  return clamp(Number.parseInt(raw, 10))
}

export function setMaxImagesPerRequest(n: number, credentialId?: string): void {
  const value = clamp(n)
  writeKeyedSetting(STORAGE_KEY, String(value), credentialId)
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new Event(CHANGE_EVENT))
  }
}

// React hook returning the live budget, re-rendering on cross-tab `storage`
// events, same-tab `CHANGE_EVENT` dispatches, and active-credential changes
// (so a profile switch picks up the new credential's value). Mirrors
// useInactivityDurationMs().
export function useMaxImagesPerRequest(): number {
  const [n, setN] = useState<number>(() => getMaxImagesPerRequest())
  useEffect(() => {
    if (typeof window === 'undefined') return
    const apply = () => setN(getMaxImagesPerRequest())
    const storageListener = (e: StorageEvent) => {
      if (storageEventMatches(e, STORAGE_KEY)) apply()
    }
    window.addEventListener('storage', storageListener)
    window.addEventListener(CHANGE_EVENT, apply)
    window.addEventListener(ACTIVE_CREDENTIAL_CHANGE_EVENT, apply)
    return () => {
      window.removeEventListener('storage', storageListener)
      window.removeEventListener(CHANGE_EVENT, apply)
      window.removeEventListener(ACTIVE_CREDENTIAL_CHANGE_EVENT, apply)
    }
  }, [])
  return n
}

export function formatMaxImagesLabel(n: number): string {
  if (n <= 0) return 'Off'
  return `${n} image${n === 1 ? '' : 's'} per request`
}

// Non-finite / negative ⇒ default; otherwise floor and clamp to the cap.
function clamp(n: number): number {
  if (!Number.isFinite(n)) return DEFAULT_MAX_IMAGES_PER_REQUEST
  const floored = Math.floor(n)
  if (floored <= 0) return 0
  return floored > MAX_IMAGES_PER_REQUEST_CAP ? MAX_IMAGES_PER_REQUEST_CAP : floored
}
