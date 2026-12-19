// The host classification is tested in @txnlab/zerosignal; these pin the
// tab's opt-out and that it reaches the SDK's policy.
import { afterEach, describe, expect, it, vi } from 'vitest'

import { isAllowLocalhost, operatorUrlAllowed } from './host-guard.ts'

afterEach(() => {
  vi.unstubAllEnvs()
})

describe('isAllowLocalhost', () => {
  it('is off unless explicitly 1/true', () => {
    vi.stubEnv('VITE_ZS_ALLOW_LOCALHOST', '')
    expect(isAllowLocalhost()).toBe(false)
    vi.stubEnv('VITE_ZS_ALLOW_LOCALHOST', '0')
    expect(isAllowLocalhost()).toBe(false)
    vi.stubEnv('VITE_ZS_ALLOW_LOCALHOST', 'false')
    expect(isAllowLocalhost()).toBe(false)
    vi.stubEnv('VITE_ZS_ALLOW_LOCALHOST', '1')
    expect(isAllowLocalhost()).toBe(true)
    vi.stubEnv('VITE_ZS_ALLOW_LOCALHOST', 'true')
    expect(isAllowLocalhost()).toBe(true)
  })
})

describe('operatorUrlAllowed', () => {
  it('blocks a private host by default and allows a public one', () => {
    vi.stubEnv('VITE_ZS_ALLOW_LOCALHOST', '')
    expect(operatorUrlAllowed('http://127.0.0.1:8080')).toBe(false)
    expect(operatorUrlAllowed('http://[::ffff:10.0.0.1]')).toBe(false)
    expect(operatorUrlAllowed('https://op.example')).toBe(true)
  })

  it('allows a private host when the localnet opt-out is set', () => {
    vi.stubEnv('VITE_ZS_ALLOW_LOCALHOST', '1')
    expect(operatorUrlAllowed('http://127.0.0.1:8080')).toBe(true)
    expect(operatorUrlAllowed('http://10.0.0.5')).toBe(true)
  })
})
