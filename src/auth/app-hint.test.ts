/* @vitest-environment jsdom */
import { afterEach, describe, expect, it, vi } from 'vitest'

import { clearAppHint, readAppHint, reconcileAppHint, writeAppHint } from './app-hint'

// The key and value shape are a contract with zerosignal-website's inline
// reader, so these assert the
// raw stored string, not just a round-trip through our own reader.
const KEY = 'zs:app'

describe('app-hint', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('writes exactly {"v":1,"state":…} under zs:app and nothing else', () => {
    writeAppHint('session')
    expect(localStorage.getItem(KEY)).toBe('{"v":1,"state":"session"}')
    writeAppHint('signed-out')
    expect(localStorage.getItem(KEY)).toBe('{"v":1,"state":"signed-out"}')
    expect(Object.keys(localStorage)).toEqual([KEY])
  })

  it('round-trips both states and reads absent as null', () => {
    expect(readAppHint()).toBeNull()
    writeAppHint('session')
    expect(readAppHint()).toBe('session')
    writeAppHint('signed-out')
    expect(readAppHint()).toBe('signed-out')
    clearAppHint()
    expect(readAppHint()).toBeNull()
    expect(localStorage.getItem(KEY)).toBeNull()
  })

  it.each([
    ['unparseable JSON', '{"v":1,'],
    ['a JSON non-object', '"session"'],
    ['JSON null', 'null'],
    ['a missing v', '{"state":"session"}'],
    ['a future v', '{"v":2,"state":"session"}'],
    ['a stringly v', '{"v":"1","state":"session"}'],
    ['an unknown state', '{"v":1,"state":"live"}'],
    ['a missing state', '{"v":1}'],
  ])('reads %s as absent', (_label, raw) => {
    localStorage.setItem(KEY, raw)
    expect(readAppHint()).toBeNull()
  })

  it('tolerates additive fields within v:1', () => {
    localStorage.setItem(KEY, '{"v":1,"state":"signed-out","extra":true}')
    expect(readAppHint()).toBe('signed-out')
  })

  it('never throws when storage does (private mode)', () => {
    const boom = () => {
      throw new DOMException('denied', 'SecurityError')
    }
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(boom)
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(boom)
    vi.spyOn(Storage.prototype, 'removeItem').mockImplementation(boom)

    expect(() => writeAppHint('session')).not.toThrow()
    expect(() => clearAppHint()).not.toThrow()
    expect(readAppHint()).toBeNull()
    expect(() => reconcileAppHint({ resumable: false, hasDeviceAccount: true })).not.toThrow()
  })

  describe('reconcileAppHint — downgrade only', () => {
    it('downgrades a stale session to signed-out when the device has account history', () => {
      writeAppHint('session')
      reconcileAppHint({ resumable: false, hasDeviceAccount: true })
      expect(readAppHint()).toBe('signed-out')
    })

    it('removes a stale session when the device has no account history', () => {
      writeAppHint('session')
      reconcileAppHint({ resumable: false, hasDeviceAccount: false })
      expect(localStorage.getItem(KEY)).toBeNull()
    })

    it('keeps session while the session is resumable', () => {
      writeAppHint('session')
      reconcileAppHint({ resumable: true, hasDeviceAccount: true })
      expect(readAppHint()).toBe('session')
    })

    it('never upgrades signed-out, even with a warm record on disk', () => {
      writeAppHint('signed-out')
      reconcileAppHint({ resumable: true, hasDeviceAccount: true })
      expect(readAppHint()).toBe('signed-out')
    })

    it('publishes signed-out, not session, for a pre-existing account with no hint', () => {
      reconcileAppHint({ resumable: true, hasDeviceAccount: true })
      expect(readAppHint()).toBe('signed-out')
    })

    it('leaves a new visitor with no key at all', () => {
      reconcileAppHint({ resumable: false, hasDeviceAccount: false })
      expect(localStorage.getItem(KEY)).toBeNull()
    })
  })
})
