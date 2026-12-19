import { afterEach, describe, expect, it, vi } from 'vitest'

import { selectCardProvider } from './select'

describe('selectCardProvider', () => {
  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it('defaults to Coinbase when no Unifold key is configured', () => {
    vi.stubEnv('VITE_UNIFOLD_PUBLISHABLE_KEY', '')
    expect(selectCardProvider()).toBe('coinbase')
  })

  it('prefers Unifold once a publishable key is configured', () => {
    vi.stubEnv('VITE_UNIFOLD_PUBLISHABLE_KEY', 'pk_test_abc')
    expect(selectCardProvider()).toBe('unifold')
  })
})
