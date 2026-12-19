/**
 * Per-profile settings re-key for account-to-account migration (Path 2).
 *
 * Because the destination account B is a DIFFERENT credentialId than the
 * source A, the per-profile, credentialId-keyed `localStorage` settings must be
 * copied A→B or B lands on cold-start defaults instead of the user's prior
 * state. The same-passkey migration never needed this — its credentialId was
 * unchanged. Folded into the shared move core so both `/migrate` and `/recover`
 * re-key.
 *
 * Carried:
 *   - inactivity duration   (hayai:inactivityDurationMs:<cred>)
 *   - inactivity posture     (hayai:inactivityPosture:<cred>)
 *   - image-tool budget      (hayai:maxImagesPerRequest:<cred>)
 *   - web-search toggle      (hayai:webSearch:<cred>)
 *   - platform-layer toggle  (hayai:platformLayer:<cred>)
 *   - routing sort           (hayai:routingSort:<cred>)
 *   - favorite operators     (hayai:favoriteOperators:<cred> — JSON id array)
 *   - only-favorites toggle  (hayai:onlyFavorites:<cred>)
 *   - allow-staging toggle   (hayai:allowStaging:<cred>)
 *   - require-TEE toggle     (hayai:requireTee:<cred>)
 *   - unify equivalent models (hayai:crossSpellingFailover:<cred> — legacy key name)
 *   - conceal chat titles     (hayai:conceal-titles:<cred>)
 *   - reasoning effort        (hayai:reasoningEffort:<cred>)
 *   - temperature             (hayai:temperature:<cred>)
 *   - top-p                   (hayai:topP:<cred>)
 *   - pub-side selection     (hayai:pubSideSelection:<cred> — model/operator/auto/require-TEE pin)
 *
 * The last three joined the list later than the rest: they are keyed per
 * profile like every other entry here, but were missed when added, so a move
 * silently dropped them on B and `clearProfileSettings` left them behind on A.
 *
 * NOT carried: theme and diagnostics discoverability are device-wide
 * (screen/device properties), not per-profile, so they stay put.
 *
 */

import { keyedStorageKey, readKeyedSetting, writeKeyedSetting } from './keyed-localstorage'
import { readPubSideSelection, writePubSideSelection } from './pub-side-persist'
import { INACTIVITY_DURATION_STORAGE_KEY } from './inactivity-duration'
import { INACTIVITY_POSTURE_STORAGE_KEY } from './inactivity-posture'
import { IMAGE_TOOL_BUDGET_STORAGE_KEY } from '../stream/image-tool-budget'
import { WEB_SEARCH_STORAGE_KEY } from '../stream/web-search-toggle'
import { PLATFORM_LAYER_STORAGE_KEY } from '../stream/platform-layer-toggle'
import { DOCS_TOOL_STORAGE_KEY } from '../stream/docs-tool-toggle'
import { REASONING_EFFORT_STORAGE_KEY } from '../stream/reasoning-effort'
import { TEMPERATURE_STORAGE_KEY, TOP_P_STORAGE_KEY } from '../stream/text-generation-params'
import { CONCEAL_TITLES_STORAGE_KEY } from '../lib/conceal-titles'
import {
  ALLOW_STAGING_STORAGE_KEY,
  REQUIRE_TEE_STORAGE_KEY,
  UNIFY_EQUIVALENT_MODELS_STORAGE_KEY,
  FAVORITE_OPERATORS_STORAGE_KEY,
  ONLY_FAVORITES_STORAGE_KEY,
  ROUTING_SORT_STORAGE_KEY,
} from '../operators/routing-prefs'

// The keyed string-valued settings copied via the keyed-localstorage helpers.
// The routing prefs (sort / favorites / only-favorites) are stored as plain
// strings too (the favorites set is a JSON-array string), so they copy A→B by
// the same value-copy as the scalars — no special-case needed. Pub-side
// selection has its own JSON shape (bigint operatorId) and is handled
// separately below.
const PROFILE_SETTING_KEYS = [
  INACTIVITY_DURATION_STORAGE_KEY,
  INACTIVITY_POSTURE_STORAGE_KEY,
  IMAGE_TOOL_BUDGET_STORAGE_KEY,
  WEB_SEARCH_STORAGE_KEY,
  PLATFORM_LAYER_STORAGE_KEY,
  DOCS_TOOL_STORAGE_KEY,
  ROUTING_SORT_STORAGE_KEY,
  FAVORITE_OPERATORS_STORAGE_KEY,
  ONLY_FAVORITES_STORAGE_KEY,
  ALLOW_STAGING_STORAGE_KEY,
  REQUIRE_TEE_STORAGE_KEY,
  UNIFY_EQUIVALENT_MODELS_STORAGE_KEY,
  CONCEAL_TITLES_STORAGE_KEY,
  REASONING_EFFORT_STORAGE_KEY,
  TEMPERATURE_STORAGE_KEY,
  TOP_P_STORAGE_KEY,
] as const

// Plus the connector settings (connectors/settings.ts; a test pins these to
// connectorSettingStorageKeys()). Literal, not imported, and chosen whole, so a
// build without the flag carries exactly the list above.
const KEYED_SETTING_BASE_KEYS: readonly string[] =
  import.meta.env.VITE_ZS_CONNECTORS === '1'
    ? [
        ...PROFILE_SETTING_KEYS,
        'hayai:connectorPrivate',
        'hayai:connectorApprovals:ask',
        'hayai:connectorApprovals:review',
        'hayai:connectorApprovals:trusted',
      ]
    : PROFILE_SETTING_KEYS

export interface SettingsRekeyResult {
  /** Base keys whose source value was present and copied to the destination. */
  copied: string[]
  /** Whether the pub-side selection (model/operator/auto) was copied. */
  pubSideCopied: boolean
}

/**
 * Copy account A's four per-profile settings to account B's credentialId
 * keys. A key with no stored source value is left untouched on B (it will
 * default), so this never writes spurious defaults. A no-op when source and
 * destination credentialIds match. Never throws — localStorage write
 * failures (private mode / quota) are swallowed by the underlying helpers.
 */
export function rekeyProfileSettings(
  fromCredentialId: string,
  toCredentialId: string,
): SettingsRekeyResult {
  const result: SettingsRekeyResult = { copied: [], pubSideCopied: false }
  if (!fromCredentialId || fromCredentialId === toCredentialId) return result

  for (const baseKey of KEYED_SETTING_BASE_KEYS) {
    const value = readKeyedSetting(baseKey, fromCredentialId)
    if (value !== null) {
      writeKeyedSetting(baseKey, value, toCredentialId)
      result.copied.push(baseKey)
    }
  }

  const pubSide = readPubSideSelection(fromCredentialId)
  if (pubSide) {
    writePubSideSelection(toCredentialId, pubSide)
    result.pubSideCopied = true
  }

  return result
}

/**
 * Remove account A's per-profile settings as part of discarding A's local
 * data after the move (the irreversible-move semantics). Drops the four
 * credentialId-keyed `localStorage` entries that `rekeyProfileSettings` just
 * copied to B. Never throws — private-mode / quota failures are swallowed.
 */
export function clearProfileSettings(credentialId: string): void {
  if (typeof localStorage === 'undefined') return
  try {
    for (const baseKey of KEYED_SETTING_BASE_KEYS) {
      localStorage.removeItem(keyedStorageKey(baseKey, credentialId))
    }
    // pub-side selection uses its own `hayai:pubSideSelection:<cred>` key.
    localStorage.removeItem(`hayai:pubSideSelection:${credentialId}`)
  } catch {
    // ignore
  }
}
