import { beforeEach, describe, expect, it, vi } from 'vitest'

import { __resetEscrowAppIdCacheForTests, resolveEscrowAppId } from './escrow-app-id'

beforeEach(() => __resetEscrowAppIdCacheForTests())

describe('resolveEscrowAppId', () => {
  it('reads the app id the build was given', () => {
    vi.stubEnv('VITE_ZS_ESCROW_APP_ID', '1002')
    expect(resolveEscrowAppId()).toBe(1002n)
  })

  it('refuses to guess when the build has none', () => {
    vi.stubEnv('VITE_ZS_ESCROW_APP_ID', '')
    expect(() => resolveEscrowAppId()).toThrow(/a localnet build needs the app id/)
  })
})
