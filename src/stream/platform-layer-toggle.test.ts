import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { getPlatformLayerEnabled, setPlatformLayerEnabled } from './platform-layer-toggle.ts'
import { setActiveCredentialId } from '../auth/active-credential'

// Platform-layer toggle is a per-profile (credentialId-keyed) preference that
// gates the `<zerosignal_platform>` system-prompt section. Like the web-search
// toggle it defaults ON — the section shipped unconditional, so an absent value
// must read as enabled until the user opts out.
describe('platform-layer toggle preference', () => {
  beforeEach(() => {
    localStorage.clear()
    setActiveCredentialId(null)
  })
  afterEach(() => {
    localStorage.clear()
    setActiveCredentialId(null)
  })

  it('defaults to true (on) when unset', () => {
    expect(getPlatformLayerEnabled()).toBe(true)
  })

  it('persists and reads back (no active credential → unkeyed key)', () => {
    setPlatformLayerEnabled(false)
    expect(getPlatformLayerEnabled()).toBe(false)
    expect(localStorage.getItem('hayai:platformLayer')).toBe('0')
    setPlatformLayerEnabled(true)
    expect(getPlatformLayerEnabled()).toBe(true)
    expect(localStorage.getItem('hayai:platformLayer')).toBe('1')
  })

  it('treats any non-"0" stored value as enabled (default-on semantics)', () => {
    localStorage.setItem('hayai:platformLayer', 'garbage')
    expect(getPlatformLayerEnabled()).toBe(true)
  })

  it('is isolated per account — settings do not bleed across accounts', () => {
    setActiveCredentialId('credAAAA')
    setPlatformLayerEnabled(false)
    expect(getPlatformLayerEnabled()).toBe(false)
    expect(localStorage.getItem('hayai:platformLayer:credAAAA')).toBe('0')

    setActiveCredentialId('credBBBB')
    expect(getPlatformLayerEnabled()).toBe(true)

    setActiveCredentialId('credAAAA')
    expect(getPlatformLayerEnabled()).toBe(false)
  })

  it('reads the explicit credentialId argument when passed', () => {
    setPlatformLayerEnabled(false, 'credAAAA')
    expect(getPlatformLayerEnabled('credAAAA')).toBe(false)
    expect(getPlatformLayerEnabled('credBBBB')).toBe(true)
  })
})
