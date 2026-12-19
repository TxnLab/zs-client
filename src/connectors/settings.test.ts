import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { writeKeyedSetting } from '../auth/keyed-localstorage'
import { getConnectorSettings } from './settings.ts'

const TRUSTED_KEY = 'hayai:connectorApprovals:trusted'

beforeEach(() => localStorage.clear())
afterEach(() => localStorage.clear())

describe('"always allow in every chat"', () => {
  // The local folder's id before it was renamed `folder`: its trust drops,
  // so its lookups ask again rather than run unasked under a new name.
  it('drops the local folder under its old `notes` id, keeping the rest', () => {
    writeKeyedSetting(TRUSTED_KEY, JSON.stringify(['notes', 'linear']), 'cred')
    expect(getConnectorSettings('cred').trustedEverywhere).toEqual(['linear'])
  })

  it('trusts nothing when the stored value is unreadable', () => {
    writeKeyedSetting(TRUSTED_KEY, '{not json', 'cred')
    expect(getConnectorSettings('cred').trustedEverywhere).toEqual([])
  })
})
