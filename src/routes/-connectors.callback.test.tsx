import { isNotFound } from '@tanstack/react-router'
import { describe, expect, it, vi } from 'vitest'

import { CONNECTOR_CALLBACK_PATH, connectorRedirectUrl } from '../connectors/oauth-callback'
import { Route } from './connectors.callback'
import source from './connectors.callback.tsx?raw'

// File-based routes are always registered, so the `beforeLoad` gate is the
// only thing standing between a production bundle and a live OAuth surface.
describe('/connectors/callback', () => {
  const beforeLoad = (Route.options as { beforeLoad: () => void }).beforeLoad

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
    let thrown: unknown
    try {
      beforeLoad()
    } catch (err) {
      thrown = err
    }
    expect(isNotFound(thrown)).toBe(true)
  })

  it('loads when VITE_ZS_CONNECTORS=1', () => {
    vi.stubEnv('VITE_ZS_CONNECTORS', '1')
    expect(() => beforeLoad()).not.toThrow()
  })

  // The redirect URI every vendor registers must be the route that exists.
  it('is the path the connect flow registers as its redirect URI', () => {
    expect(source).toContain(`createFileRoute('${CONNECTOR_CALLBACK_PATH}')`)
    expect(connectorRedirectUrl()).toBe(`${window.location.origin}/connectors/callback`)
  })
})
