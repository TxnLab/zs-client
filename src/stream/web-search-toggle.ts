// Privacy toggle for the operator's outbound-web built-in tools. When off, the
// pipeline omits the web tools from the request's tools[], so the model can't
// send queries or URLs to the internet mid-conversation. Aimed at users on a
// passthrough (anonymous, not fully-private) operator who don't want any
// outbound web traffic — a stricter posture than the always-on default.
//
// Gates all THREE outbound-web tools together (a single "Web search" switch):
//   - zs_web_search   — web search queries
//   - zs_web_read     — fetch/read a URL
//   - zs_image_search — image search
// These are free built-ins (no per-call USDC), so gating them off costs nothing
// on the reserve except dropping the tool-loop headroom term when they were the
// only tools offered (mirrored in chat/use-low-balance.ts). The two image tools
// (zs_image_generation / zs_image_edit) are governed separately by the image
// budget (image-tool-budget.ts), not this toggle.
//
// Per-profile (credentialId-keyed) when a profile is active —
// `hayai:webSearch:<credentialId>`. Whether an account allows outbound web
// reflects that account's privacy posture, so it belongs to the account (like
// conceal-titles / routing / the image budget), not the device. Pre-unlock /
// tests fall through to the unkeyed legacy key, which the keyed-localstorage
// helper migrates keyed on first read.
//
// Boolean preference, **default ON** — today every advertised zs_* tool is
// spliced unconditionally, so an unset value must read as enabled to preserve
// that behavior (only an explicit '0' turns it off). A same-tab custom event
// fires on `set` so the composer popover and the Settings switch stay in sync
// without waiting on the cross-tab `storage` event.

import { useEffect, useState } from 'react'
import { ACTIVE_CREDENTIAL_CHANGE_EVENT } from '../auth/active-credential'
import {
  readKeyedSetting,
  storageEventMatches,
  writeKeyedSetting,
} from '../auth/keyed-localstorage'

// Wire `type` strings for the operator's outbound-web built-in tools, advertised
// in /v1/zs/details `builtin_tools[]`. Unlike the image tools these carry no
// per-call cost, so they're spliced unconditionally unless this toggle is off.
export const ZS_WEB_SEARCH_TOOL = 'zs_web_search'
export const ZS_WEB_READ_TOOL = 'zs_web_read'
export const ZS_IMAGE_SEARCH_TOOL = 'zs_image_search'

// The set the single "Web search" toggle gates together. Typed ReadonlySet so
// callers treat it as a read-only membership check.
export const WEB_SEARCH_TOOL_TYPES: ReadonlySet<string> = new Set([
  ZS_WEB_SEARCH_TOOL,
  ZS_WEB_READ_TOOL,
  ZS_IMAGE_SEARCH_TOOL,
])

export function isWebSearchTool(type: string): boolean {
  return WEB_SEARCH_TOOL_TYPES.has(type)
}

/** Everything that decides whether the web tools ride a turn. */
export interface WebToolGate {
  /** The user's Web search setting. */
  webSearchEnabled: boolean
  /** The connectors exfiltration rule turned them off for this turn
   *  (connectors/guardrails.ts). Always false in builds without connectors. */
  connectorSuppressed: boolean
}

/**
 * Whether an operator built-in may ride this turn, as far as the web-tool gates
 * go. The ONE predicate behind both the pipeline's `wireTools` and the composer's
 * spend estimate: the escrow sizes tool-loop headroom from the wire body, so a
 * second notion of which tools ride would misprice the turn.
 */
export function isWebToolOffered(type: string, gate: WebToolGate): boolean {
  return !isWebSearchTool(type) || (gate.webSearchEnabled && !gate.connectorSuppressed)
}

const STORAGE_KEY = 'hayai:webSearch'
// Re-exported so the Path 2 settings re-key can copy this per-profile value
// A→B without hardcoding the base key. See src/auth/settings-rekey.ts.
export const WEB_SEARCH_STORAGE_KEY = STORAGE_KEY
const CHANGE_EVENT = 'zs:web-search-changed'

// Default ON: absent/unset reads as enabled; only an explicit '0' disables. This
// keeps the pre-toggle behavior (web tools always offered) for every existing
// user until they opt out.
export function getWebSearchEnabled(credentialId?: string): boolean {
  return readKeyedSetting(STORAGE_KEY, credentialId) !== '0'
}

export function setWebSearchEnabled(on: boolean, credentialId?: string): void {
  writeKeyedSetting(STORAGE_KEY, on ? '1' : '0', credentialId)
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new Event(CHANGE_EVENT))
  }
}

// React hook: returns the live toggle value, re-rendering on cross-tab
// `storage` events, same-tab change-event dispatches, and active-credential
// changes (so a profile switch picks up the new credential's value). Lazy-
// initialised from localStorage so the first render already reflects the
// persisted value. Mirrors useConcealTitles() / useMaxImagesPerRequest().
export function useWebSearchEnabled(): boolean {
  const [on, setOn] = useState<boolean>(() => getWebSearchEnabled())
  useEffect(() => {
    if (typeof window === 'undefined') return
    const apply = () => setOn(getWebSearchEnabled())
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
  return on
}
