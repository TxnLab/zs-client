import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { resetAlgodClient, getAlgodClient } from './algod'
import {
  ALGOD_CONFIG_CHANGE_EVENT,
  ALGOD_ENDPOINT_STORAGE_KEY,
  ALGOD_TOKEN_STORAGE_KEY,
  getAlgodEndpointOverride,
  getAlgodTokenOverride,
  normalizeAlgodEndpoint,
  normalizeAlgodToken,
  setAlgodEndpointOverride,
  setAlgodTokenOverride,
  useAlgodEndpointOverride,
  useAlgodTokenOverride,
} from './algod-endpoint-pref'

beforeEach(() => {
  localStorage.clear()
  resetAlgodClient()
})
afterEach(() => {
  localStorage.clear()
})

describe('normalizeAlgodEndpoint', () => {
  it('returns null for blank / missing input', () => {
    expect(normalizeAlgodEndpoint(null)).toBeNull()
    expect(normalizeAlgodEndpoint(undefined)).toBeNull()
    expect(normalizeAlgodEndpoint('')).toBeNull()
    expect(normalizeAlgodEndpoint('   ')).toBeNull()
  })

  it('returns null for a non-http(s) string', () => {
    expect(normalizeAlgodEndpoint('not-a-url')).toBeNull()
    expect(normalizeAlgodEndpoint('ftp://node.example')).toBeNull()
    expect(normalizeAlgodEndpoint('node.example')).toBeNull()
  })

  it('returns null for host-less / malformed URLs the old prefix check let through', () => {
    // These passed `/^https?:\/\//` but are not usable endpoints. `https://`
    // stripped its trailing slashes to `https:`; `https://foo bar` was stored
    // verbatim and broke every algod request.
    expect(normalizeAlgodEndpoint('https://')).toBeNull()
    expect(normalizeAlgodEndpoint('http://')).toBeNull()
    expect(normalizeAlgodEndpoint('https://foo bar')).toBeNull()
  })

  it('rejects a query or fragment, which algosdk would fold into the baseURL', () => {
    // `new Algodv2('', 'https://node.example#x')` yields baseURL
    // `https://node.example/#x/`, so every joined `/v2/...` path lands on the
    // origin root instead — a valid-looking endpoint that breaks every request.
    expect(normalizeAlgodEndpoint('https://node.example#frag')).toBeNull()
    expect(normalizeAlgodEndpoint('https://node.example?token=abc')).toBeNull()
  })

  it('rejects embedded credentials rather than persisting them', () => {
    expect(normalizeAlgodEndpoint('https://user:pass@node.example')).toBeNull()
    expect(normalizeAlgodEndpoint('https://user@node.example')).toBeNull()
  })

  it('trims whitespace and strips trailing slashes', () => {
    expect(normalizeAlgodEndpoint('  https://node.example///  ')).toBe('https://node.example')
  })

  it('accepts http and localhost (bring-your-own-node)', () => {
    expect(normalizeAlgodEndpoint('http://localhost:4001')).toBe('http://localhost:4001')
  })

  it('keeps a base path but normalizes the scheme and host case', () => {
    expect(normalizeAlgodEndpoint('HTTPS://Node.Example/')).toBe('https://node.example')
    expect(normalizeAlgodEndpoint('https://node.example/algod/')).toBe('https://node.example/algod')
  })
})

describe('normalizeAlgodToken', () => {
  it('returns null for blank / missing input', () => {
    expect(normalizeAlgodToken(null)).toBeNull()
    expect(normalizeAlgodToken(undefined)).toBeNull()
    expect(normalizeAlgodToken('')).toBeNull()
    expect(normalizeAlgodToken('   ')).toBeNull()
  })

  it('trims and otherwise preserves the opaque token', () => {
    expect(normalizeAlgodToken('  my-secret-token  ')).toBe('my-secret-token')
  })
})

describe('get/set/clear override', () => {
  it('is null when unset', () => {
    expect(getAlgodEndpointOverride()).toBeNull()
  })

  it('persists a normalized override and reads it back', () => {
    setAlgodEndpointOverride('https://my-node.example//')
    expect(localStorage.getItem(ALGOD_ENDPOINT_STORAGE_KEY)).toBe('https://my-node.example')
    expect(getAlgodEndpointOverride()).toBe('https://my-node.example')
  })

  it('clears the override on null', () => {
    setAlgodEndpointOverride('https://my-node.example')
    setAlgodEndpointOverride(null)
    expect(localStorage.getItem(ALGOD_ENDPOINT_STORAGE_KEY)).toBeNull()
    expect(getAlgodEndpointOverride()).toBeNull()
  })

  it('clears the override on malformed input rather than storing junk', () => {
    setAlgodEndpointOverride('https://my-node.example')
    setAlgodEndpointOverride('not-a-url')
    expect(getAlgodEndpointOverride()).toBeNull()
  })
})

describe('cache invalidation + change event', () => {
  // This module only announces; `algod.ts` owns the cache and listens. These
  // cases cover that seam end-to-end — a change here must drop the client
  // there, with no component mounted to broker it.
  it('rebuilds the algod client after an override change', () => {
    const before = getAlgodClient()
    setAlgodEndpointOverride('http://localhost:4001')
    const after = getAlgodClient()
    expect(after).not.toBe(before)
  })

  it('rebuilds the algod client after another tab writes the override', () => {
    const before = getAlgodClient()
    localStorage.setItem(ALGOD_ENDPOINT_STORAGE_KEY, 'http://localhost:4001')
    window.dispatchEvent(
      new StorageEvent('storage', {
        key: ALGOD_ENDPOINT_STORAGE_KEY,
        newValue: 'http://localhost:4001',
        storageArea: localStorage,
      }),
    )
    expect(getAlgodClient()).not.toBe(before)
  })

  it('ignores a storage event for an unrelated key', () => {
    const before = getAlgodClient()
    window.dispatchEvent(
      new StorageEvent('storage', {
        key: 'hayai:somethingElse',
        newValue: 'x',
        storageArea: localStorage,
      }),
    )
    expect(getAlgodClient()).toBe(before)
  })

  it('dispatches the change event on set and clear', () => {
    const spy = vi.fn()
    window.addEventListener(ALGOD_CONFIG_CHANGE_EVENT, spy)
    setAlgodEndpointOverride('https://my-node.example')
    setAlgodEndpointOverride(null)
    window.removeEventListener(ALGOD_CONFIG_CHANGE_EVENT, spy)
    expect(spy).toHaveBeenCalledTimes(2)
  })
})

describe('get/set/clear token override', () => {
  it('is null when unset', () => {
    expect(getAlgodTokenOverride()).toBeNull()
  })

  it('persists a trimmed token and reads it back', () => {
    setAlgodTokenOverride('  my-token  ')
    expect(localStorage.getItem(ALGOD_TOKEN_STORAGE_KEY)).toBe('my-token')
    expect(getAlgodTokenOverride()).toBe('my-token')
  })

  it('clears the token on null / blank input', () => {
    setAlgodTokenOverride('my-token')
    setAlgodTokenOverride('   ')
    expect(localStorage.getItem(ALGOD_TOKEN_STORAGE_KEY)).toBeNull()
    expect(getAlgodTokenOverride()).toBeNull()
  })

  it('rebuilds the algod client and fires the change event on a token change', () => {
    const spy = vi.fn()
    window.addEventListener(ALGOD_CONFIG_CHANGE_EVENT, spy)
    const before = getAlgodClient()
    setAlgodTokenOverride('my-token')
    const after = getAlgodClient()
    window.removeEventListener(ALGOD_CONFIG_CHANGE_EVENT, spy)
    expect(after).not.toBe(before)
    expect(spy).toHaveBeenCalledTimes(1)
  })
})

describe('hooks', () => {
  it('export functions (smoke — behavior covered via the section test)', () => {
    expect(typeof useAlgodEndpointOverride).toBe('function')
    expect(typeof useAlgodTokenOverride).toBe('function')
  })
})
