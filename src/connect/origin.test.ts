import { describe, expect, it } from 'vitest'

import { MAX_CONNECT_ORIGIN_BYTES, canonicalConnectOrigin } from './origin'

// It sizes the funding note's plaintext, which is on chain: changing it changes
// a shape already written.
it('MAX_CONNECT_ORIGIN_BYTES is https://, a 253-character host and :65535', () => {
  expect(MAX_CONNECT_ORIGIN_BYTES).toBe(267)
})

describe('canonicalConnectOrigin', () => {
  it('accepts an https origin as-is', () => {
    expect(canonicalConnectOrigin('https://app.example.com')).toBe('https://app.example.com')
    expect(canonicalConnectOrigin('https://app.example.com:8443')).toBe(
      'https://app.example.com:8443',
    )
  })

  // Same origin, so the same key: a second spelling must not mint a second key.
  it('lowercases scheme and host', () => {
    expect(canonicalConnectOrigin('HTTPS://App.Example.COM')).toBe('https://app.example.com')
  })

  it('accepts loopback over http, for local dev servers', () => {
    expect(canonicalConnectOrigin('http://localhost:5174')).toBe('http://localhost:5174')
    expect(canonicalConnectOrigin('http://127.0.0.1:8080')).toBe('http://127.0.0.1:8080')
    expect(canonicalConnectOrigin('http://[::1]:8080')).toBe('http://[::1]:8080')
  })

  it('refuses http anywhere else', () => {
    expect(canonicalConnectOrigin('http://app.example.com')).toBeNull()
    expect(canonicalConnectOrigin('http://localhost.example.com')).toBeNull()
  })

  // Not an origin: trimming any of these would derive a key for a string the
  // app never sent, and a targetOrigin the browser would never match.
  it.each([
    'https://app.example.com/',
    'https://app.example.com/path',
    'https://app.example.com?x=1',
    'https://app.example.com#x',
    'https://user:pw@app.example.com',
    'https://app.example.com:443',
    ' https://app.example.com',
    '',
    'null',
    'app.example.com',
    'file:///etc/passwd',
    'javascript:alert(1)',
  ])('refuses %j', (input) => {
    expect(canonicalConnectOrigin(input)).toBeNull()
  })
})
