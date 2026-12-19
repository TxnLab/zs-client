import { isNotFound } from '@tanstack/react-router'
import { describe, expect, it, vi } from 'vitest'

import { Route as ProbeRoute } from './dev.connectors'

// The probe must 404 unless the build opted in. File-based routes are always
// registered, so the `beforeLoad` gate is the only thing standing between a
// production bundle and a live OAuth surface. (Its callback is the production
// one now: -connectors.callback.test.tsx.)
type BeforeLoad = () => void

const gates: Array<[string, BeforeLoad]> = [
  ['/dev/connectors', (ProbeRoute.options as { beforeLoad: BeforeLoad }).beforeLoad],
]

describe.each(gates)('%s gate', (_path, beforeLoad) => {
  it('is notFound when VITE_ZS_CONNECTORS is unset', () => {
    let thrown: unknown
    try {
      beforeLoad()
    } catch (err) {
      thrown = err
    }
    expect(isNotFound(thrown)).toBe(true)
  })

  it('is notFound for any value other than 1', () => {
    vi.stubEnv('VITE_ZS_CONNECTORS', 'true')
    expect(() => beforeLoad()).toThrow()
  })

  it('loads when VITE_ZS_CONNECTORS=1', () => {
    vi.stubEnv('VITE_ZS_CONNECTORS', '1')
    expect(() => beforeLoad()).not.toThrow()
  })
})
