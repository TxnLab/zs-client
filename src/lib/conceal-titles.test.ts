import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { getConcealTitles, setConcealTitles } from './conceal-titles'
import { setActiveCredentialId } from '../auth/active-credential'

// Conceal-titles is a per-profile (credentialId-keyed) preference: each
// account remembers its own posture, so switching accounts does not inherit
// it. With no active credential (pre-unlock / these tests' default) the
// keyed helpers fall through to the unkeyed legacy key.
describe('conceal-titles preference', () => {
  beforeEach(() => {
    localStorage.clear()
    setActiveCredentialId(null)
  })
  afterEach(() => {
    localStorage.clear()
    setActiveCredentialId(null)
  })

  it('defaults to false when unset', () => {
    expect(getConcealTitles()).toBe(false)
  })

  it('persists and reads back (no active credential → unkeyed key)', () => {
    setConcealTitles(true)
    expect(getConcealTitles()).toBe(true)
    expect(localStorage.getItem('hayai:conceal-titles')).toBe('1')
    setConcealTitles(false)
    expect(getConcealTitles()).toBe(false)
  })

  it('is isolated per account — settings do not bleed across accounts', () => {
    setActiveCredentialId('credAAAA')
    setConcealTitles(true)
    expect(getConcealTitles()).toBe(true)
    expect(localStorage.getItem('hayai:conceal-titles:credAAAA')).toBe('1')

    // Switch to a fresh account: it starts unset (false), independent of A.
    setActiveCredentialId('credBBBB')
    expect(getConcealTitles()).toBe(false)

    // Turning it off for B leaves A untouched.
    setConcealTitles(false)
    setActiveCredentialId('credAAAA')
    expect(getConcealTitles()).toBe(true)
  })

  it('reads the explicit credentialId argument when passed', () => {
    setConcealTitles(true, 'credAAAA')
    expect(getConcealTitles('credAAAA')).toBe(true)
    expect(getConcealTitles('credBBBB')).toBe(false)
  })
})
