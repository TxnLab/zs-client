import { isNotFound } from '@tanstack/react-router'
import { describe, expect, it, vi } from 'vitest'

import { Route } from './connect'

// File-based routes are always registered, so `beforeLoad` is all that keeps
// a build without the flag from serving a page that hands out keys.
describe('/connect', () => {
  const beforeLoad = (Route.options as { beforeLoad: () => void }).beforeLoad

  function thrownBy(): unknown {
    try {
      beforeLoad()
    } catch (err) {
      return err
    }
    return undefined
  }

  it('is notFound when VITE_ZS_CONNECT is unset', () => {
    expect(isNotFound(thrownBy())).toBe(true)
  })

  it('is notFound for any value other than 1', () => {
    vi.stubEnv('VITE_ZS_CONNECT', 'true')
    expect(isNotFound(thrownBy())).toBe(true)
  })

  it('loads when VITE_ZS_CONNECT=1', () => {
    vi.stubEnv('VITE_ZS_CONNECT', '1')
    expect(thrownBy()).toBeUndefined()
  })
})
