import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import {
  ZS_IMAGE_SEARCH_TOOL,
  ZS_WEB_READ_TOOL,
  ZS_WEB_SEARCH_TOOL,
  getWebSearchEnabled,
  isWebSearchTool,
  setWebSearchEnabled,
} from './web-search-toggle.ts'
import { setActiveCredentialId } from '../auth/active-credential'

// Web-search toggle is a per-profile (credentialId-keyed) preference. Unlike
// conceal-titles it defaults ON — an absent value must read as enabled so every
// existing user keeps the pre-toggle behavior (web tools always offered) until
// they explicitly opt out.
describe('web-search toggle preference', () => {
  beforeEach(() => {
    localStorage.clear()
    setActiveCredentialId(null)
  })
  afterEach(() => {
    localStorage.clear()
    setActiveCredentialId(null)
  })

  it('defaults to true (on) when unset', () => {
    expect(getWebSearchEnabled()).toBe(true)
  })

  it('persists and reads back (no active credential → unkeyed key)', () => {
    setWebSearchEnabled(false)
    expect(getWebSearchEnabled()).toBe(false)
    expect(localStorage.getItem('hayai:webSearch')).toBe('0')
    setWebSearchEnabled(true)
    expect(getWebSearchEnabled()).toBe(true)
    expect(localStorage.getItem('hayai:webSearch')).toBe('1')
  })

  it('treats any non-"0" stored value as enabled (default-on semantics)', () => {
    localStorage.setItem('hayai:webSearch', 'garbage')
    expect(getWebSearchEnabled()).toBe(true)
  })

  it('is isolated per account — settings do not bleed across accounts', () => {
    setActiveCredentialId('credAAAA')
    setWebSearchEnabled(false)
    expect(getWebSearchEnabled()).toBe(false)
    expect(localStorage.getItem('hayai:webSearch:credAAAA')).toBe('0')

    // A fresh account starts at the default (on), independent of A.
    setActiveCredentialId('credBBBB')
    expect(getWebSearchEnabled()).toBe(true)

    // Turning it on for B leaves A's off state untouched.
    setWebSearchEnabled(true)
    setActiveCredentialId('credAAAA')
    expect(getWebSearchEnabled()).toBe(false)
  })

  it('reads the explicit credentialId argument when passed', () => {
    setWebSearchEnabled(false, 'credAAAA')
    expect(getWebSearchEnabled('credAAAA')).toBe(false)
    expect(getWebSearchEnabled('credBBBB')).toBe(true)
  })

  it('recognises the three outbound-web wire types (and nothing else)', () => {
    expect(isWebSearchTool(ZS_WEB_SEARCH_TOOL)).toBe(true)
    expect(isWebSearchTool(ZS_WEB_READ_TOOL)).toBe(true)
    expect(isWebSearchTool(ZS_IMAGE_SEARCH_TOOL)).toBe(true)
    expect(isWebSearchTool('zs_image_generation')).toBe(false)
    expect(isWebSearchTool('zs_some_other_tool')).toBe(false)
  })
})
