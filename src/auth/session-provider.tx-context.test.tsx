/* @vitest-environment jsdom */
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import { act, render } from '@testing-library/react'

import { SessionProvider } from './session-provider'
import { getActiveSessionTxContext, setActiveSessionTxContext } from './session-tx-context'
import { getAlgorandClient, resetAlgodClient } from '../algorand/algod'
import { ALGOD_ENDPOINT_STORAGE_KEY } from '../algorand/algod-endpoint-pref'

const FAKE_PK = new Uint8Array(32).fill(0xab)

let signCalls = 0

vi.mock('./session-client', () => {
  class SessionClient {
    constructor(events?: { onTransport?: (m: string) => void }) {
      events?.onTransport?.('fallback')
    }
    async connect() {
      return 'fallback' as const
    }
    async status() {
      return { hasKey: true, loadedAt: Date.now(), publicKey: FAKE_PK }
    }
    async load() {}
    async clear() {}
    async sign(_message: Uint8Array) {
      signCalls++
      return new Uint8Array(64).fill(7)
    }
    getMode() {
      return 'fallback' as const
    }
  }
  return {
    SessionClient,
    VaultRequestError: class extends Error {},
  }
})

vi.mock('./activity', () => ({
  createActivityTracker: () => ({
    claimOwnership: () => {},
    releaseOwnership: () => {},
    setThresholdMs: () => {},
    stop: () => {},
  }),
}))

vi.mock('./idb', () => ({
  getSession: async (_credentialId: string) => null,
  getAllSessionRecords: async () => [],
  putSession: async (_credentialId: string) => {},
  deleteSession: async (_credentialId: string) => {},
  armSessionWriters: () => {},
  disarmSessionWriters: () => {},
  isSessionLive: () => true,
}))

vi.mock('./sign-submit', () => ({
  addressFromPublicKey: () => 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAY5HFKQ',
  ensureSessionFunded: async () => ({ state: 'noop' }),
}))

describe('SessionProvider — session-tx-context plumbing', () => {
  beforeEach(() => {
    signCalls = 0
    setActiveSessionTxContext(null)
    localStorage.clear()
    resetAlgodClient()
  })

  afterEach(() => {
    setActiveSessionTxContext(null)
    localStorage.clear()
    resetAlgodClient()
  })

  it('populates the module-level context after the warm-status effect resolves', async () => {
    const { unmount } = render(
      <SessionProvider>
        <span>child</span>
      </SessionProvider>,
    )

    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
    })

    const ctx = getActiveSessionTxContext()
    expect(ctx).not.toBeNull()
    expect(ctx?.payerAddress).toBe('AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAY5HFKQ')

    // Signer reaches the underlying session-client.sign through the closure.
    const sig = await ctx!.signer.sign(new Uint8Array([1, 2, 3]))
    expect(sig).toBeInstanceOf(Uint8Array)
    expect(sig.length).toBe(64)
    expect(signCalls).toBe(1)

    unmount()

    expect(getActiveSessionTxContext()).toBeNull()
  })

  it('carries the payer signer onto the client rebuilt by an endpoint change', async () => {
    const { unmount } = render(
      <SessionProvider>
        <span>child</span>
      </SessionProvider>,
    )

    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
    })

    const address = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAY5HFKQ'
    const before = getAlgorandClient()
    const signer = before.account.getSigner(address)
    expect(signer).toBeTypeOf('function')

    localStorage.setItem(ALGOD_ENDPOINT_STORAGE_KEY, 'http://localhost:4001')
    window.dispatchEvent(
      new StorageEvent('storage', {
        key: ALGOD_ENDPOINT_STORAGE_KEY,
        newValue: 'http://localhost:4001',
        storageArea: localStorage,
      }),
    )

    // Synchronous on purpose — no act(), no effect flush. The signer registry
    // lives in algod.ts and is applied at construction, so the rebuilt client
    // carries the SAME signer with no window in which a caller could observe
    // an unsigned client. Re-registration via a React effect could not offer
    // this: it lands a tick later.
    const after = getAlgorandClient()
    expect(after).not.toBe(before)
    expect(after.account.getSigner(address)).toBe(signer)

    unmount()
  })
})
