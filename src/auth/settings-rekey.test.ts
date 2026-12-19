import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { clearProfileSettings, rekeyProfileSettings } from './settings-rekey.ts'
import { INACTIVITY_DURATION_STORAGE_KEY } from './inactivity-duration.ts'
import { INACTIVITY_POSTURE_STORAGE_KEY } from './inactivity-posture.ts'
import { IMAGE_TOOL_BUDGET_STORAGE_KEY } from '../stream/image-tool-budget.ts'
import { CONCEAL_TITLES_STORAGE_KEY } from '../lib/conceal-titles.ts'
import { keyedStorageKey } from './keyed-localstorage.ts'
import { readPubSideSelection, writePubSideSelection } from './pub-side-persist.ts'
import {
  REASONING_EFFORT_STORAGE_KEY,
  getReasoningEffort,
  setReasoningEffort,
} from '../stream/reasoning-effort.ts'
import {
  TEMPERATURE_STORAGE_KEY,
  TOP_P_STORAGE_KEY,
  getTemperature,
  getTopP,
  setTemperature,
  setTopP,
} from '../stream/text-generation-params.ts'

const A = 'credAAAA'
const B = 'credBBBB'

beforeEach(() => {
  localStorage.clear()
})

describe('rekeyProfileSettings (Path 2 settings carry A→B)', () => {
  it('copies the three keyed scalar settings to the destination credentialId', () => {
    localStorage.setItem(keyedStorageKey(INACTIVITY_DURATION_STORAGE_KEY, A), '600000')
    localStorage.setItem(keyedStorageKey(INACTIVITY_POSTURE_STORAGE_KEY, A), 'logout')
    localStorage.setItem(keyedStorageKey(IMAGE_TOOL_BUDGET_STORAGE_KEY, A), '8')

    const result = rekeyProfileSettings(A, B)

    expect(localStorage.getItem(keyedStorageKey(INACTIVITY_DURATION_STORAGE_KEY, B))).toBe('600000')
    expect(localStorage.getItem(keyedStorageKey(INACTIVITY_POSTURE_STORAGE_KEY, B))).toBe('logout')
    expect(localStorage.getItem(keyedStorageKey(IMAGE_TOOL_BUDGET_STORAGE_KEY, B))).toBe('8')
    expect(result.copied).toHaveLength(3)
  })

  it('carries the per-account conceal-titles preference A→B', () => {
    localStorage.setItem(keyedStorageKey(CONCEAL_TITLES_STORAGE_KEY, A), '1')

    const result = rekeyProfileSettings(A, B)

    expect(localStorage.getItem(keyedStorageKey(CONCEAL_TITLES_STORAGE_KEY, B))).toBe('1')
    expect(result.copied).toContain(CONCEAL_TITLES_STORAGE_KEY)
  })

  it('copies the pub-side selection (model/operator/auto/require-TEE pin, bigint operatorId)', () => {
    // The pin is `true` here on purpose: it rides along inside the same JSON
    // blob, so a rekey that dropped it would move a profile to a new credential
    // and silently un-pin an attested-only selection — a security constraint
    // lost to a settings move, with nothing on screen saying so.
    writePubSideSelection(A, {
      operatorId: 42n,
      modelId: 'gpt-x',
      autoMode: false,
      requireTee: true,
    })

    const result = rekeyProfileSettings(A, B)

    const carried = readPubSideSelection(B)
    expect(carried).toEqual({
      operatorId: 42n,
      modelId: 'gpt-x',
      autoMode: false,
      requireTee: true,
    })
    expect(result.pubSideCopied).toBe(true)
  })

  it('leaves a setting with no source value unset on the destination (no spurious defaults)', () => {
    // Only posture is set on A; the other two are absent.
    localStorage.setItem(keyedStorageKey(INACTIVITY_POSTURE_STORAGE_KEY, A), 'logout')

    const result = rekeyProfileSettings(A, B)

    expect(localStorage.getItem(keyedStorageKey(INACTIVITY_POSTURE_STORAGE_KEY, B))).toBe('logout')
    expect(localStorage.getItem(keyedStorageKey(INACTIVITY_DURATION_STORAGE_KEY, B))).toBeNull()
    expect(localStorage.getItem(keyedStorageKey(IMAGE_TOOL_BUDGET_STORAGE_KEY, B))).toBeNull()
    expect(result.copied).toEqual([INACTIVITY_POSTURE_STORAGE_KEY])
    expect(result.pubSideCopied).toBe(false)
  })

  it('does NOT carry device-wide settings (theme stays put)', () => {
    localStorage.setItem('hayai:theme', 'dark')
    localStorage.setItem(keyedStorageKey(INACTIVITY_POSTURE_STORAGE_KEY, A), 'lock')

    rekeyProfileSettings(A, B)

    // No B-keyed theme key was minted — theme is device-wide, not per-profile.
    expect(localStorage.getItem(keyedStorageKey('hayai:theme', B))).toBeNull()
    expect(localStorage.getItem('hayai:theme')).toBe('dark')
  })

  it('is a no-op when source and destination credentialIds match', () => {
    localStorage.setItem(keyedStorageKey(INACTIVITY_POSTURE_STORAGE_KEY, A), 'logout')
    const result = rekeyProfileSettings(A, A)
    expect(result.copied).toHaveLength(0)
    expect(result.pubSideCopied).toBe(false)
  })
})

describe('generation-parameter settings (added to the keyed list later)', () => {
  // These three are keyed per profile like every other entry, but were missed
  // when they were added — so a move silently dropped them on B and
  // clearProfileSettings left them behind on A. Asserted through the REAL
  // setters/readers so a renamed key breaks the test rather than sliding past it.
  it('carries reasoning effort, temperature and top-p A→B', () => {
    setReasoningEffort('high', A)
    setTemperature(0.7, A)
    setTopP(0.9, A)

    const result = rekeyProfileSettings(A, B)

    expect(getReasoningEffort(B)).toBe('high')
    expect(getTemperature(B)).toBe(0.7)
    expect(getTopP(B)).toBe(0.9)
    expect(result.copied).toContain(REASONING_EFFORT_STORAGE_KEY)
    expect(result.copied).toContain(TEMPERATURE_STORAGE_KEY)
    expect(result.copied).toContain(TOP_P_STORAGE_KEY)
  })

  it('clears them off the discarded profile', () => {
    setReasoningEffort('low', A)
    setTemperature(1.4, A)
    setTopP(0.5, A)

    clearProfileSettings(A)

    expect(localStorage.getItem(keyedStorageKey(REASONING_EFFORT_STORAGE_KEY, A))).toBeNull()
    expect(localStorage.getItem(keyedStorageKey(TEMPERATURE_STORAGE_KEY, A))).toBeNull()
    expect(localStorage.getItem(keyedStorageKey(TOP_P_STORAGE_KEY, A))).toBeNull()
  })

  it('leaves another profile’s values untouched', () => {
    setReasoningEffort('high', A)
    setReasoningEffort('low', B)

    clearProfileSettings(A)

    expect(getReasoningEffort(B)).toBe('low')
  })
})

// settings-rekey lists the connector keys as literals (so a build without the
// flag drops connectors/settings.ts entirely); this pins them to what it writes.
describe('connector settings', () => {
  afterEach(() => {
    vi.unstubAllEnvs()
    vi.resetModules()
  })

  it('are copied and cleared under exactly the keys connectors/settings writes', async () => {
    vi.stubEnv('VITE_ZS_CONNECTORS', '1')
    vi.resetModules()
    const rekey = await import('./settings-rekey.ts')
    const settings = await import('../connectors/settings.ts')
    settings.setConnectorSetting('privateConnectors', true, 'cred-A')
    settings.setConnectorSetting('askBeforeLookup', false, 'cred-A')
    settings.setConnectorSetting('reviewResults', true, 'cred-A')
    settings.setTrustedEverywhere('notion', true, 'cred-A')
    const { copied } = rekey.rekeyProfileSettings('cred-A', 'cred-B')
    expect(copied).toEqual(expect.arrayContaining(settings.connectorSettingStorageKeys()))
    expect(settings.getConnectorSettings('cred-B')).toEqual({
      privateConnectors: true,
      askBeforeLookup: false,
      reviewResults: true,
      trustedEverywhere: ['notion'],
    })
    rekey.clearProfileSettings('cred-A')
    expect(settings.getConnectorSettings('cred-A')).toEqual({
      privateConnectors: false,
      askBeforeLookup: true,
      reviewResults: false,
      trustedEverywhere: [],
    })
  })

  it('are not listed in a build without connectors', async () => {
    vi.stubEnv('VITE_ZS_CONNECTORS', '')
    vi.resetModules()
    const rekey = await import('./settings-rekey.ts')
    localStorage.setItem('hayai:connectorPrivate:cred-A', '1')
    expect(rekey.rekeyProfileSettings('cred-A', 'cred-B').copied).not.toContain(
      'hayai:connectorPrivate',
    )
  })
})
