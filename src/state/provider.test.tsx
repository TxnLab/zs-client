/* @vitest-environment jsdom */
import 'fake-indexeddb/auto'
import { cleanup, render } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'

const SESSION = {
  ready: false,
  publicKey: null,
  address: null,
  credentialId: null,
  client: null,
}
const useGrantNameSync = vi.hoisted(() => vi.fn())
vi.mock('./grant-name-sync.ts', () => ({ useGrantNameSync }))
vi.mock('../auth/session-provider.tsx', () => ({ useSession: () => SESSION }))

import { AppStoreProvider } from './provider'

afterEach(cleanup)

// The one place that starts it. Without it no name would leave this device.
it('syncs the names of the session’s own grants', () => {
  render(<AppStoreProvider>{null}</AppStoreProvider>)
  // The very one: with nothing set in it, any that is as empty would be equal.
  expect(useGrantNameSync.mock.calls[0]?.[0]).toBe(SESSION)
})
