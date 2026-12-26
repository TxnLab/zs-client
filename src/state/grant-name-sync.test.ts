/* @vitest-environment jsdom */
import { cleanup, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { start, stop } = vi.hoisted(() => ({ start: vi.fn(), stop: vi.fn() }))
vi.mock('../connect/agent-names-sync.ts', () => ({
  startGrantNameSync: (args: unknown) => {
    start(args)
    return stop
  },
}))

import { syncGrantNames, useGrantNameSync } from './grant-name-sync'

const ARGS = { client: {} as never, mainAddress: 'MAIN', credentialId: 'cred' }
const settle = () => new Promise((resolve) => setTimeout(resolve, 0))

beforeEach(() => {
  vi.clearAllMocks()
  vi.stubEnv('VITE_ZS_CONNECT', '1')
})
afterEach(() => {
  cleanup()
  vi.unstubAllEnvs()
})

describe('syncGrantNames', () => {
  it('syncs the session’s names until it ends', async () => {
    const end = syncGrantNames(ARGS)
    await vi.waitFor(() => expect(start).toHaveBeenCalledExactlyOnceWith(ARGS))
    await settle()
    expect(stop).not.toHaveBeenCalled()
    end()
    expect(stop).toHaveBeenCalledTimes(1)
  })

  // The next account's names would be read and written with this one's key.
  it('starts nothing for a session that ended while it was loading', async () => {
    syncGrantNames(ARGS)()
    await settle()
    await settle()
    expect(start).not.toHaveBeenCalled()
  })

  it('does nothing without a session, or in a build without Connect', async () => {
    syncGrantNames(null)
    vi.stubEnv('VITE_ZS_CONNECT', '')
    syncGrantNames(ARGS)
    await settle()
    await settle()
    expect(start).not.toHaveBeenCalled()
  })
})

describe('useGrantNameSync', () => {
  const SESSION = { ready: true, client: ARGS.client, address: 'MAIN', credentialId: 'cred' }

  it.each([
    ['is ready', { ready: false }],
    ['has its worker', { client: null }],
    ['has its address', { address: null }],
    ['has its passkey', { credentialId: null }],
  ])('starts once the session %s', async (_what, missing) => {
    const { rerender, unmount } = renderHook(useGrantNameSync, {
      initialProps: { ...SESSION, ...missing } as Parameters<typeof useGrantNameSync>[0],
    })
    await settle()
    await settle()
    expect(start).not.toHaveBeenCalled()
    rerender(SESSION)
    await vi.waitFor(() => expect(start).toHaveBeenCalledExactlyOnceWith(ARGS))
    await settle()
    // The session's other parts change too, and it goes on.
    rerender({ ...SESSION })
    expect(stop).not.toHaveBeenCalled()
    unmount()
    expect(stop).toHaveBeenCalledTimes(1)
  })

  it('stops for one account, and starts for the next', async () => {
    const { rerender } = renderHook(useGrantNameSync, { initialProps: SESSION })
    await vi.waitFor(() => expect(start).toHaveBeenCalledTimes(1))
    await settle()
    rerender({ ...SESSION, address: 'NEXT', credentialId: 'next' })
    expect(stop).toHaveBeenCalledTimes(1)
    await vi.waitFor(() => expect(start).toHaveBeenCalledTimes(2))
    expect(start).toHaveBeenLastCalledWith({
      ...ARGS,
      mainAddress: 'NEXT',
      credentialId: 'next',
    })
  })
})
