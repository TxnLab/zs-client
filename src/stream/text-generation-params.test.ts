import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { setActiveCredentialId } from '../auth/active-credential.ts'
import { keyedStorageKey } from '../auth/keyed-localstorage.ts'
import {
  TEMPERATURE_RANGE,
  TOP_P_RANGE,
  getTemperature,
  getTopP,
  setTemperature,
  setTopP,
} from './text-generation-params.ts'

const TEMPERATURE_KEY = 'hayai:temperature'
const TOP_P_KEY = 'hayai:topP'

describe('text-generation-params setting', () => {
  beforeEach(() => {
    localStorage.clear()
    setActiveCredentialId(null)
  })
  afterEach(() => {
    localStorage.clear()
    setActiveCredentialId(null)
  })

  it('is unset (null) when nothing is stored', () => {
    expect(getTemperature()).toBeNull()
    expect(getTopP()).toBeNull()
  })

  it('exposes the documented ranges', () => {
    expect(TEMPERATURE_RANGE).toEqual({ min: 0, max: 2, step: 0.1, default: 1 })
    expect(TOP_P_RANGE).toEqual({ min: 0, max: 1, step: 0.05, default: 1 })
  })

  it('round-trips a set value', () => {
    setTemperature(0.7)
    expect(getTemperature()).toBe(0.7)
    setTopP(0.5)
    expect(getTopP()).toBe(0.5)
  })

  it('sends an explicit value even when equal to the display default', () => {
    setTemperature(1)
    expect(getTemperature()).toBe(1)
    setTopP(1)
    expect(getTopP()).toBe(1)
  })

  it('set(null) clears back to unset', () => {
    setTemperature(0.3)
    expect(getTemperature()).toBe(0.3)
    setTemperature(null)
    expect(getTemperature()).toBeNull()

    setTopP(0.8)
    expect(getTopP()).toBe(0.8)
    setTopP(null)
    expect(getTopP()).toBeNull()
  })

  it('clamps a set value into range', () => {
    setTemperature(5)
    expect(getTemperature()).toBe(2)
    setTemperature(-1)
    expect(getTemperature()).toBe(0)
    setTopP(9)
    expect(getTopP()).toBe(1)
  })

  it('treats out-of-range stored values as unset', () => {
    localStorage.setItem(TEMPERATURE_KEY, '3.5')
    expect(getTemperature()).toBeNull()
    localStorage.setItem(TOP_P_KEY, '2')
    expect(getTopP()).toBeNull()
  })

  it('treats garbage stored values as unset', () => {
    localStorage.setItem(TEMPERATURE_KEY, 'not-a-number')
    expect(getTemperature()).toBeNull()
    localStorage.setItem(TOP_P_KEY, '')
    expect(getTopP()).toBeNull()
  })

  it('keys per credential and falls back to the legacy unkeyed value on first read', () => {
    // Legacy unkeyed value written before any profile was active.
    localStorage.setItem(TEMPERATURE_KEY, '0.4')
    setActiveCredentialId('cred-a')
    // First keyed read migrates the legacy value keyed for this credential.
    expect(getTemperature()).toBe(0.4)
    expect(localStorage.getItem(keyedStorageKey(TEMPERATURE_KEY, 'cred-a'))).toBe('0.4')

    // A second credential reads its own keyed slot (still falls back to the
    // unkeyed legacy value on its own first read).
    setActiveCredentialId('cred-b')
    setTemperature(0.9)
    expect(getTemperature()).toBe(0.9)

    // Switching back gets cred-a's value, not cred-b's.
    setActiveCredentialId('cred-a')
    expect(getTemperature()).toBe(0.4)
  })

  it('fires a same-tab change event on set', () => {
    const onTemp = vi.fn()
    const onTopP = vi.fn()
    window.addEventListener('zs:temperature-changed', onTemp)
    window.addEventListener('zs:top-p-changed', onTopP)
    setTemperature(0.6)
    setTopP(0.6)
    expect(onTemp).toHaveBeenCalledTimes(1)
    expect(onTopP).toHaveBeenCalledTimes(1)
    // Clearing also fires (so an open pane re-reads the now-unset value).
    setTemperature(null)
    expect(onTemp).toHaveBeenCalledTimes(2)
    window.removeEventListener('zs:temperature-changed', onTemp)
    window.removeEventListener('zs:top-p-changed', onTopP)
  })
})
