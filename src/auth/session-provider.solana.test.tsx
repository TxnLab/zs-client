/* @vitest-environment jsdom */
import { act, render } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { setRail } from '../rail/rail'

const PK_A = new Uint8Array(32).fill(0xab)
const PK_B = new Uint8Array(32).fill(0xcd)

const h = vi.hoisted(() => ({
  setActiveZsSession: vi.fn(),
  // One pending answer per solanaKey() call, resolved by the test.
  solanaKeyCalls: [] as ((k: { address: string; publicKey: number[] }) => void)[],
  onLoaded: null as ((pk: Uint8Array) => void) | null,
  onCleared: null as (() => void) | null,
  // The key the worker holds. The provider shows a key another tab loaded only
  // once the worker confirms it, so a test that announces one sets this too.
  workerKey: null as Uint8Array | null,
  ensureSessionFunded: vi.fn(async () => ({ state: 'noop' })),
}))

vi.mock('../stream/zs-client', () => ({ setActiveZsSession: h.setActiveZsSession }))

vi.mock('./session-client', () => {
  class SessionClient {
    constructor(events?: {
      onTransport?: (m: string) => void
      onLoaded?: (pk: Uint8Array) => void
      onCleared?: () => void
    }) {
      events?.onTransport?.('fallback')
      h.onLoaded = events?.onLoaded ?? null
      h.onCleared = events?.onCleared ?? null
    }
    async connect() {
      return 'fallback' as const
    }
    async status() {
      return { hasKey: true, loadedAt: Date.now(), publicKey: h.workerKey }
    }
    async load() {}
    async clear() {}
    async sign() {
      return new Uint8Array(64)
    }
    solanaKey() {
      return new Promise((resolve) => h.solanaKeyCalls.push(resolve))
    }
    async solanaSign() {
      return new Uint8Array(64)
    }
    getMode() {
      return 'fallback' as const
    }
  }
  return { SessionClient, VaultRequestError: class extends Error {} }
})

vi.mock('./activity', () => ({
  createActivityTracker: () => ({
    claimOwnership: () => {},
    watchCredential: () => {},
    releaseOwnership: () => {},
    setThresholdMs: () => {},
    stop: () => {},
  }),
}))

vi.mock('./idb', () => ({
  getSession: async () => null,
  getAllSessionRecords: async () => [
    { key: 'cred-a', pkSession: PK_A },
    { key: 'cred-b', pkSession: PK_B },
  ],
  putSession: async () => {},
  deleteSession: async () => {},
  updateSelectedModel: async () => {},
  armSessionWriters: () => {},
  disarmSessionWriters: () => {},
  isSessionLive: () => true,
}))

vi.mock('./sign-submit', () => ({
  addressFromPublicKey: () => 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAY5HFKQ',
  ensureSessionFunded: h.ensureSessionFunded,
}))

import { SessionProvider, useSession } from './session-provider'

let seen: string | null = null
let unlocked = false
function Probe() {
  const session = useSession()
  seen = session.solanaAddress
  unlocked = session.publicKey !== null
  return null
}

/** Another tab loads `pk` into the worker, which announces it to this one. */
async function peerLoads(pk: Uint8Array) {
  h.workerKey = pk
  await act(async () => h.onLoaded!(pk))
  await flush()
}

async function flush() {
  await act(async () => {
    for (let i = 0; i < 8; i++) await Promise.resolve()
  })
}

async function mount() {
  const r = render(
    <SessionProvider>
      <Probe />
    </SessionProvider>,
  )
  await flush()
  return r
}

async function answerSolanaKey(address: string) {
  const resolve = h.solanaKeyCalls.shift()
  if (!resolve) throw new Error('no solanaKey call pending')
  await act(async () => resolve({ address, publicKey: [] }))
  await flush()
}

const lastSession = () => h.setActiveZsSession.mock.calls.at(-1)?.[0]

beforeEach(() => {
  localStorage.clear()
  vi.stubEnv('VITE_ZS_SOLANA', '1')
  vi.stubEnv('VITE_ALGOD_NETWORK', 'testnet')
  h.setActiveZsSession.mockClear()
  h.ensureSessionFunded.mockClear()
  h.solanaKeyCalls.length = 0
  h.workerKey = PK_A
  seen = null
  unlocked = false
})

afterEach(() => {
  vi.unstubAllEnvs()
  localStorage.clear()
})

describe('the session on the Solana rail', () => {
  it('builds no Client until the Solana account is known, then builds it with one', async () => {
    setRail('solana', 'cred-a')
    const { unmount } = await mount()
    expect(h.solanaKeyCalls).toHaveLength(1)
    expect(h.setActiveZsSession.mock.calls.every(([s]) => s === null)).toBe(true)

    await answerSolanaKey('SOL_A')
    expect(lastSession()).toMatchObject({
      credentialId: 'cred-a',
      solana: { address: 'SOL_A', sign: expect.any(Function) },
    })
    unmount()
  })

  it('never pairs a re-unlocked session with the last session’s account', async () => {
    setRail('solana', 'cred-a')
    const { unmount } = await mount()
    await answerSolanaKey('SOL_A')
    expect(seen).toBe('SOL_A')

    // Locked, then the same passkey unlocked again: the same credential, and
    // the same key bytes in a new array. The account is the last unlock's
    // until the worker answers for this one.
    await act(async () => h.onCleared!())
    await peerLoads(new Uint8Array(PK_A))
    expect(unlocked).toBe(true)
    expect(seen).toBeNull()
    expect(lastSession()).toBeNull()

    await answerSolanaKey('SOL_A2')
    expect(seen).toBe('SOL_A2')
    expect(lastSession()).toMatchObject({ solana: { address: 'SOL_A2' } })
    unmount()
  })

  it('never pairs another passkey’s session with the last one’s account', async () => {
    setRail('solana', 'cred-a')
    setRail('solana', 'cred-b')
    const { unmount } = await mount()
    await answerSolanaKey('SOL_A')
    expect(seen).toBe('SOL_A')

    await peerLoads(PK_B)
    expect(seen).toBeNull()
    expect(lastSession()).toBeNull()

    await answerSolanaKey('SOL_B')
    expect(seen).toBe('SOL_B')
    expect(lastSession()).toMatchObject({ solana: { address: 'SOL_B' } })
    unmount()
  })

  it('gives an Algorand session no Solana part, even after a switch from Solana', async () => {
    setRail('solana', 'cred-a')
    const { unmount } = await mount()
    await answerSolanaKey('SOL_A')

    await act(async () => setRail('algorand', 'cred-a'))
    await flush()
    expect(lastSession()).not.toBeNull()
    expect(lastSession()).not.toHaveProperty('solana')
    unmount()
  })

  // A funder's ALGO pays for the Algorand account's setup. Only an unlock or
  // the choice of Algorand sets it up: adopting a key another tab unlocked, or
  // a reload's, is neither, and two tabs setting up one account can both
  // submit.
  it.each([
    ['a passkey that hasn’t chosen', () => {}],
    ['a passkey on Solana', () => setRail('solana', 'cred-a')],
    ['a passkey on Algorand', () => setRail('algorand', 'cred-a')],
    ['a build without the Solana rail', () => vi.stubEnv('VITE_ZS_SOLANA', '')],
  ])('never sets up the Algorand account on adopting a key, for %s', async (_l, given) => {
    given()
    const { unmount } = await mount()
    await act(async () => h.onCleared!())
    expect(unlocked).toBe(false)
    await peerLoads(PK_A)
    expect(unlocked).toBe(true)
    await act(async () => setRail('algorand', 'cred-a'))
    await flush()
    expect(h.ensureSessionFunded).not.toHaveBeenCalled()
    unmount()
  })

  it('sets up the Algorand account of the unlocked key when asked', async () => {
    let session: ReturnType<typeof useSession> | null = null
    function Capture() {
      session = useSession()
      return null
    }
    const { unmount } = render(
      <SessionProvider>
        <Capture />
      </SessionProvider>,
    )
    await flush()
    await act(async () => session!.provisionAlgorand())
    expect(h.ensureSessionFunded).toHaveBeenCalledTimes(1)
    expect(h.ensureSessionFunded).toHaveBeenCalledWith(
      expect.anything(),
      'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAY5HFKQ',
    )
    unmount()
  })

  // Algorand is every passkey's until it opts into Solana.
  it('builds the Algorand Client for a passkey that hasn’t chosen', async () => {
    const { unmount } = await mount()
    expect(lastSession()).toMatchObject({ credentialId: 'cred-a' })
    expect(lastSession()).not.toHaveProperty('solana')
    expect(h.solanaKeyCalls).toHaveLength(0)
    unmount()
  })

  it('never derives the Solana key for a passkey on Algorand', async () => {
    setRail('algorand', 'cred-a')
    const { unmount } = await mount()
    expect(h.solanaKeyCalls).toHaveLength(0)
    expect(lastSession()).not.toHaveProperty('solana')
    expect(lastSession()).toMatchObject({ credentialId: 'cred-a' })
    unmount()
  })
})
