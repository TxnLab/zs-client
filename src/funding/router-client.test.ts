import { HTTPError } from '@txnlab/haystack-router'
import { describe, expect, it } from 'vitest'

import { isRouterRejection } from './router-client'

describe('isRouterRejection', () => {
  it.each([401, 403, 429])('classifies a %i as a durable key rejection', (status) => {
    expect(isRouterRejection(new HTTPError(status, 'nope', null))).toBe(status)
  })

  it.each([400, 404, 500, 502, 503])('treats a %i as transient', (status) => {
    expect(isRouterRejection(new HTTPError(status, 'nope', null))).toBeNull()
  })

  it('ignores non-HTTP errors', () => {
    expect(isRouterRejection(new Error('network hiccup'))).toBeNull()
    expect(isRouterRejection(new TypeError('Failed to fetch'))).toBeNull()
    expect(isRouterRejection(null)).toBeNull()
    expect(isRouterRejection(undefined)).toBeNull()
    expect(isRouterRejection('429')).toBeNull()
  })

  it('matches on shape, not identity, so a re-thrown error still classifies', () => {
    // Duck-typed on purpose: the real HTTPError may cross a chunk boundary or
    // be reconstructed, and `instanceof` would quietly stop matching.
    expect(isRouterRejection({ name: 'HTTPError', status: 429 })).toBe(429)
    // …but a bare object wearing the status alone is not a router rejection.
    expect(isRouterRejection({ status: 429 })).toBeNull()
    expect(isRouterRejection({ name: 'HTTPError', status: '429' })).toBeNull()
  })
})
