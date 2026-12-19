// Per-profile connector settings (Settings → Connectors): Private connectors,
// the Approvals pair the request and result-review cards read, and the
// connectors the user always allows in every chat.
//
// Keyed `<base>:<credentialId>` like the other tool settings. New keys, not the
// /dev/connectors switch's device-level `hayai:connectorGuard:attestedOnly`:
// the keyed reader migrates an unkeyed value into every profile on first read,
// and a dev experiment is not a choice the user made.

import { useSyncExternalStore } from 'react'

import { ACTIVE_CREDENTIAL_CHANGE_EVENT } from '../auth/active-credential'
import {
  readKeyedSetting,
  storageEventMatches,
  writeKeyedSetting,
} from '../auth/keyed-localstorage'
import { isChatVendorId, type ChatVendorId } from './chat-allowlist'

export interface ConnectorSettings {
  /** Connector content only to attested nodes (posture rev 3). Default OFF: opt-in during Beta. */
  privateConnectors: boolean
  /** "Ask before each lookup". Default ON during Beta. */
  askBeforeLookup: boolean
  /** "Review results before sending". Default OFF. */
  reviewResults: boolean
  /** "Always allow … in every chat": lookups these make skip the request card. */
  trustedEverywhere: readonly ChatVendorId[]
}

type SwitchName = 'privateConnectors' | 'askBeforeLookup' | 'reviewResults'

const KEYS: Record<SwitchName, string> = {
  privateConnectors: 'hayai:connectorPrivate',
  askBeforeLookup: 'hayai:connectorApprovals:ask',
  reviewResults: 'hayai:connectorApprovals:review',
}
const TRUSTED_KEY = 'hayai:connectorApprovals:trusted'

export const CONNECTOR_SETTINGS_CHANGE_EVENT = 'zs:connector-settings-changed'

/** Base keys for the settings re-key (src/auth/settings-rekey.ts). A function,
 *  not a constant, so a build without connectors drops the module entirely. */
export function connectorSettingStorageKeys(): string[] {
  return [...Object.values(KEYS), TRUSTED_KEY]
}

// A JSON array of vendor ids. Anything unreadable trusts nothing, so a corrupt
// value brings the prompts back rather than silencing them.
function readTrusted(credentialId?: string): ChatVendorId[] {
  const raw = readKeyedSetting(TRUSTED_KEY, credentialId)
  if (raw === null) return []
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return [
      ...new Set(
        parsed.filter((v): v is ChatVendorId => typeof v === 'string' && isChatVendorId(v)),
      ),
    ]
  } catch {
    return []
  }
}

export function getConnectorSettings(credentialId?: string): ConnectorSettings {
  return {
    privateConnectors: readKeyedSetting(KEYS.privateConnectors, credentialId) === '1',
    // Only an explicit '0' turns it off: an unreadable store keeps the checkpoint.
    askBeforeLookup: readKeyedSetting(KEYS.askBeforeLookup, credentialId) !== '0',
    reviewResults: readKeyedSetting(KEYS.reviewResults, credentialId) === '1',
    trustedEverywhere: readTrusted(credentialId),
  }
}

function announce(): void {
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new Event(CONNECTOR_SETTINGS_CHANGE_EVENT))
  }
}

export function setConnectorSetting(name: SwitchName, on: boolean, credentialId?: string): void {
  writeKeyedSetting(KEYS[name], on ? '1' : '0', credentialId)
  announce()
}

/** Adds or removes a connector from "always allow in every chat". */
export function setTrustedEverywhere(
  vendor: ChatVendorId,
  trusted: boolean,
  credentialId?: string,
): void {
  const current = readTrusted(credentialId)
  const next = trusted ? [...new Set([...current, vendor])] : current.filter((v) => v !== vendor)
  writeKeyedSetting(TRUSTED_KEY, JSON.stringify(next), credentialId)
  announce()
}

export function subscribeConnectorSettings(onChange: () => void): () => void {
  if (typeof window === 'undefined') return () => {}
  const storage = (e: StorageEvent) => {
    if (connectorSettingStorageKeys().some((k) => storageEventMatches(e, k))) onChange()
  }
  window.addEventListener('storage', storage)
  window.addEventListener(CONNECTOR_SETTINGS_CHANGE_EVENT, onChange)
  window.addEventListener(ACTIVE_CREDENTIAL_CHANGE_EVENT, onChange)
  return () => {
    window.removeEventListener('storage', storage)
    window.removeEventListener(CONNECTOR_SETTINGS_CHANGE_EVENT, onChange)
    window.removeEventListener(ACTIVE_CREDENTIAL_CHANGE_EVENT, onChange)
  }
}

// useSyncExternalStore needs the same object back until a value changes.
let snapshot: ConnectorSettings | null = null
function stableSettings(): ConnectorSettings {
  const next = getConnectorSettings()
  if (
    !snapshot ||
    snapshot.privateConnectors !== next.privateConnectors ||
    snapshot.askBeforeLookup !== next.askBeforeLookup ||
    snapshot.reviewResults !== next.reviewResults ||
    snapshot.trustedEverywhere.join() !== next.trustedEverywhere.join()
  ) {
    snapshot = next
  }
  return snapshot
}

export function useConnectorSettings(): ConnectorSettings {
  return useSyncExternalStore(subscribeConnectorSettings, stableSettings, stableSettings)
}
