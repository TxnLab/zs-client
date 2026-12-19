import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  clearPrivacyOverride,
  hasPrivacyOverride,
  isPrivacyEnabled,
  setPrivacyEnabled,
} from './privacy-config.ts'

beforeEach(() => {
  // The runtime override lives in localStorage (device-wide). Clear it so the
  // env-only cases below aren't perturbed by an override-case leak.
  localStorage.clear()
})
afterEach(() => {
  vi.unstubAllEnvs()
  localStorage.clear()
})

describe('isPrivacyEnabled', () => {
  // 3.0 cutover: privacy is default-ON. `false` / `0` are the only off
  // switches (mirrors the proxy, where `privacy: false` / PROXY_ZS_PRIVACY=
  // false is the sole disable). Everything else — including unset — is on.
  it('is on for the empty/unset baseline (default-on)', () => {
    vi.stubEnv('VITE_ZS_PRIVACY', '')
    expect(isPrivacyEnabled()).toBe(true)
  })

  it('stays on for explicit opt-in values', () => {
    for (const v of ['true', '1']) {
      vi.stubEnv('VITE_ZS_PRIVACY', v)
      expect(isPrivacyEnabled()).toBe(true)
    }
  })

  it('is off only for the explicit opt-out values "false" / "0"', () => {
    for (const v of ['false', '0']) {
      vi.stubEnv('VITE_ZS_PRIVACY', v)
      expect(isPrivacyEnabled()).toBe(false)
    }
  })

  it('stays on for any other value (only false / 0 disable)', () => {
    for (const v of ['yes', 'TRUE', 'on', 'off', 'no']) {
      vi.stubEnv('VITE_ZS_PRIVACY', v)
      expect(isPrivacyEnabled()).toBe(true)
    }
  })

  describe('runtime device-wide override', () => {
    it('override ON wins over an env default of off', () => {
      vi.stubEnv('VITE_ZS_PRIVACY', 'false')
      setPrivacyEnabled(true)
      expect(isPrivacyEnabled()).toBe(true)
      expect(hasPrivacyOverride()).toBe(true)
    })

    it('override OFF wins over an env default of on', () => {
      vi.stubEnv('VITE_ZS_PRIVACY', '')
      setPrivacyEnabled(false)
      expect(isPrivacyEnabled()).toBe(false)
      expect(hasPrivacyOverride()).toBe(true)
    })

    it('clearing the override falls back to the env default', () => {
      vi.stubEnv('VITE_ZS_PRIVACY', '')
      setPrivacyEnabled(false)
      expect(isPrivacyEnabled()).toBe(false)
      clearPrivacyOverride()
      expect(hasPrivacyOverride()).toBe(false)
      expect(isPrivacyEnabled()).toBe(true)
    })

    it('has no override for a fresh baseline', () => {
      expect(hasPrivacyOverride()).toBe(false)
    })
  })
})
