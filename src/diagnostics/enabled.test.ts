import { afterEach, describe, expect, it, vi } from 'vitest'
import { diagnosticsEnabled } from './enabled'

// `setup-env.ts` stubs VITE_ZS_DIAGNOSTICS='1' before every
// test and `vi.unstubAllEnvs()` afterwards; cases re-stub per assertion.
// `import.meta.env.DEV` is `true` under vitest, so the prod
// short-circuit isn't exercised here — it's a compile-time constant
// Vite folds in `pnpm run build`.
describe('diagnosticsEnabled', () => {
  afterEach(() => {
    window.history.replaceState(null, '', '/')
  })

  it('is true when VITE_ZS_DIAGNOSTICS=1', () => {
    vi.stubEnv('VITE_ZS_DIAGNOSTICS', '1')
    expect(diagnosticsEnabled()).toBe(true)
  })

  it('is false when the env knob is unset and there is no ?diagnostics=1', () => {
    vi.stubEnv('VITE_ZS_DIAGNOSTICS', '')
    expect(diagnosticsEnabled()).toBe(false)
  })

  it('is true when ?diagnostics=1 is in the URL even with the env knob unset', () => {
    vi.stubEnv('VITE_ZS_DIAGNOSTICS', '')
    window.history.replaceState(null, '', '/chat/new?diagnostics=1')
    expect(diagnosticsEnabled()).toBe(true)
  })
})
