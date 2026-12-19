/* @vitest-environment jsdom */
import { act, render } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { captureRailInvite, getRail, setRail } from '../rail/rail'

// The Algorand account's setup (ensureSessionFunded) can spend a funder's
// ALGO, so an unlock runs it only for a passkey that pays on Algorand. The
// worker, IDB, WebAuthn and crypto are mocked; coldStart and warmStart are
// the provider's own.

const PK = new Uint8Array(32).fill(0xaa)
const CRED = 'A'

const h = vi.hoisted(() => ({
  workerKey: null as Uint8Array | null,
  records: [] as { key: string; pkSession: Uint8Array }[],
  ensureSessionFunded: vi.fn(async () => ({ state: 'noop' })),
}))

vi.mock('./session-client', () => {
  class SessionClient {
    async connect() {
      return 'fallback' as const
    }
    async status() {
      return h.workerKey
        ? { hasKey: true, loadedAt: 1, publicKey: h.workerKey }
        : { hasKey: false, loadedAt: null, publicKey: null }
    }
    async load(_rootKey: Uint8Array, pk: Uint8Array) {
      h.workerKey = pk
    }
    async clear() {
      h.workerKey = null
    }
    async sign() {
      return new Uint8Array(64)
    }
    solanaKey() {
      return new Promise(() => {})
    }
  }
  return { SessionClient, VaultRequestError: class extends Error {} }
})

vi.mock('./idb', () => ({
  getSession: async (cid: string) =>
    h.records.find((r) => r.key === cid)
      ? {
          key: cid,
          ciphertext: new Uint8Array(0),
          nonce: new Uint8Array(0),
          aad: new Uint8Array(0),
          pkSession: PK,
          createdAt: 0,
          lastActivityAt: 0,
        }
      : null,
  getAllSessionRecords: async () => h.records,
  putSession: async (cid: string) => {
    h.records = [...h.records.filter((r) => r.key !== cid), { key: cid, pkSession: PK }]
  },
  deleteSession: async (cid: string) => {
    h.records = h.records.filter((r) => r.key !== cid)
  },
  updateSelectedModel: async () => {},
  armSessionWriters: () => {},
  disarmSessionWriters: () => {},
  isSessionLive: () => true,
}))

vi.mock('./webauthn', () => ({
  authenticate: async () => ({ credentialId: CRED, prfOutput: new Uint8Array(32) }),
  register: async () => ({ credentialId: CRED, prfEnabled: true }),
}))
vi.mock('./crypto', () => ({
  deriveWrapKey: async () => ({}),
  wrapKeyFingerprint: async () => 'fp',
  deriveSessionMaterial: async () => ({ rootKey: new Uint8Array(32), publicKey: PK }),
  encryptSecret: async () => ({
    ciphertext: new Uint8Array(0),
    nonce: new Uint8Array(0),
    aad: new Uint8Array(0),
  }),
  decryptSecret: async () => new Uint8Array(32),
}))
vi.mock('./sign-submit', () => ({
  addressFromPublicKey: () => 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAY5HFKQ',
  ensureSessionFunded: h.ensureSessionFunded,
}))
vi.mock('../persistence/device-account-probe', () => ({
  probeDeviceConversationActivity: async () => false,
}))
vi.mock('./activity', () => ({
  createActivityTracker: () => ({
    claimOwnership: () => {},
    releaseOwnership: () => {},
    setThresholdMs: () => {},
    stop: () => {},
  }),
}))
vi.mock('../router/lifecycle', () => ({
  ensureRouterWarm: () => {},
  terminateRouterWorker: () => {},
}))
vi.mock('../stream/zs-client', () => ({ setActiveZsSession: () => {} }))

import {
  type ColdStartResult,
  SessionProvider,
  useSession,
  type WarmStartResult,
} from './session-provider'

let session: ReturnType<typeof useSession> | null = null
function Capture() {
  session = useSession()
  return null
}

async function boot() {
  const view = render(
    <SessionProvider inactivityThresholdMs={60_000}>
      <Capture />
    </SessionProvider>,
  )
  await act(async () => {
    for (let i = 0; i < 12; i++) await Promise.resolve()
  })
  return view
}

beforeEach(() => {
  localStorage.clear()
  vi.stubEnv('VITE_ZS_SOLANA', '1')
  vi.stubEnv('VITE_ALGOD_NETWORK', 'testnet')
  h.workerKey = null
  h.records = []
  h.ensureSessionFunded.mockClear()
  session = null
})

afterEach(() => {
  vi.unstubAllEnvs()
  localStorage.clear()
})

const coldStart = async () => {
  let r: ColdStartResult | null = null
  await act(async () => {
    r = await session!.coldStart()
  })
  return r!
}
const signUp = async () => {
  let r: ColdStartResult | null = null
  await act(async () => {
    r = await session!.coldStart({ allowCredentialId: CRED, signUp: true })
  })
  return r!
}
const warmStart = async () => {
  h.records = [{ key: CRED, pkSession: PK }]
  let r: WarmStartResult | null = null
  await act(async () => {
    r = await session!.warmStart()
  })
  return r!
}

describe('an unlock sets up the Algorand account', () => {
  // Algorand is every passkey's until it opts into Solana.
  it.each([
    ['coldStart', coldStart],
    ['warmStart', warmStart],
  ] as const)('for a passkey that hasn’t chosen a network (%s)', async (_l, unlock) => {
    const { unmount } = await boot()
    expect((await unlock()).funding).toEqual({ state: 'noop' })
    expect(h.ensureSessionFunded).toHaveBeenCalledTimes(1)
    unmount()
  })

  // An invited sign-up takes the invite before the unlock decides, so no
  // funder ALGO goes to an account its owner came to Solana to avoid.
  it('not for a passkey signing up by an invite onto Solana', async () => {
    captureRailInvite('?try=solana-devnet')
    const { unmount } = await boot()
    expect((await signUp()).funding).toBeNull()
    expect(h.ensureSessionFunded).not.toHaveBeenCalled()
    expect(getRail(CRED)).toBe('solana')
    unmount()
  })

  // On mainnet no existing passkey has chosen a rail, so an invite left on the
  // device must not move whoever signs in or unlocks next onto test money.
  it.each([
    ['coldStart', coldStart],
    ['warmStart', warmStart],
  ] as const)(
    'for an existing passkey unlocking with an invite waiting (%s)',
    async (_l, unlock) => {
      captureRailInvite('?try=solana-devnet')
      const { unmount } = await boot()
      expect((await unlock()).funding).toEqual({ state: 'noop' })
      expect(h.ensureSessionFunded).toHaveBeenCalledTimes(1)
      expect(getRail(CRED)).toBe('algorand')
      expect(getRail(null)).toBe('algorand')
      unmount()
    },
  )

  it.each([
    ['coldStart', coldStart],
    ['warmStart', warmStart],
  ] as const)('not for a passkey on Solana (%s)', async (_l, unlock) => {
    setRail('solana', CRED)
    const { unmount } = await boot()
    expect((await unlock()).funding).toBeNull()
    expect(h.ensureSessionFunded).not.toHaveBeenCalled()
    unmount()
  })

  it.each([
    ['coldStart', coldStart],
    ['warmStart', warmStart],
  ] as const)('for a passkey on Algorand (%s)', async (_l, unlock) => {
    setRail('algorand', CRED)
    const { unmount } = await boot()
    expect((await unlock()).funding).toEqual({ state: 'noop' })
    expect(h.ensureSessionFunded).toHaveBeenCalledTimes(1)
    unmount()
  })

  it.each([
    ['coldStart', coldStart],
    ['warmStart', warmStart],
  ] as const)('for every passkey in a build without the Solana rail (%s)', async (_l, unlock) => {
    vi.stubEnv('VITE_ZS_SOLANA', '')
    const { unmount } = await boot()
    expect((await unlock()).funding).toEqual({ state: 'noop' })
    expect(h.ensureSessionFunded).toHaveBeenCalledTimes(1)
    unmount()
  })
})
