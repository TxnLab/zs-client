/* @vitest-environment jsdom */
import { cleanup, renderHook, waitFor } from '@testing-library/react'
import { act } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { addressFromPublicKey } from '../auth/sign-submit'

// /migrate checks the apps the old account connected (ZeroSignal Connect)
// before it offers the move: the new account could not switch them off. The
// check reads the old account through the worker's auxiliary slot, and only
// in a build with Connect, and only on /migrate.

const SOURCE_KEY = new Uint8Array(32).fill(7)
const SOURCE = addressFromPublicKey(SOURCE_KEY)
const OTHER_SOURCE_KEY = new Uint8Array(32).fill(8)

const m = vi.hoisted(() => ({
  gate: vi.fn(),
  algorandSweep: vi.fn(),
  registerPasskey: vi.fn(),
  // The account the next passkey ceremony loads; SOURCE_KEY when null.
  sourceKey: null as Uint8Array | null,
}))

const client = {
  clearAuxiliary: vi.fn(() => Promise.resolve()),
  sign: vi.fn(),
  derive: vi.fn(async () => 'AGE-SECRET-KEY-1'),
  status: vi.fn(async () => ({ publicKey: null, auxiliaryPublicKey: SOURCE_KEY })),
  loadAuxiliaryFromPhrase: vi.fn(async () => ({ publicKey: SOURCE_KEY, loadedAt: 1 })),
}

vi.mock('../connect/move-gate', () => ({
  checkConnectMoveGate: (args: unknown) => m.gate(args),
}))
vi.mock('../auth/session-provider', () => ({
  useSession: () => ({
    client,
    loadAuxiliaryFromCredential: async () => ({
      publicKey: m.sourceKey ?? SOURCE_KEY,
      credentialId: 'credA',
    }),
    registerPasskey: m.registerPasskey,
    coldStart: vi.fn(),
  }),
}))
vi.mock('@tanstack/react-router', () => ({ useRouter: () => ({ navigate: vi.fn() }) }))
vi.mock('react-redux', () => ({ useDispatch: () => vi.fn() }))
vi.mock('../state/conversation/hydration', () => ({ runHydration: vi.fn() }))
vi.mock('./migration-source', () => ({ takeMigrationSourceCredentialId: () => 'credA' }))
vi.mock('./discard-source', () => ({ discardSourceLocalData: vi.fn(async () => {}) }))
vi.mock('../auth/settings-rekey', () => ({ rekeyProfileSettings: vi.fn() }))
vi.mock('../persistence/index', () => ({
  carryHistory: vi.fn(async () => ({ conversations: 0, messages: 0 })),
  createAgeCodec: vi.fn(async () => ({})),
  locateProfileByCodec: vi.fn(async () => ({ credentialId: null })),
  readProfileHistoryRecords: vi.fn(async () => ({ conversations: [], messages: [] })),
}))
vi.mock('../rail/rail', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../rail/rail')>()),
  solanaRailAvailable: () => false,
}))
vi.mock('./onchain', () => ({
  readAccount: async () => ({ algoMicroalgos: 5_000_000n, holdings: [], usdcAssetId: null }),
}))
vi.mock('../auth/account-sweep', () => ({
  sweepAccount: (...a: unknown[]) => m.algorandSweep(...a),
}))

import { useAccountMove } from './use-account-move'

type Hook = ReturnType<typeof renderHook<ReturnType<typeof useAccountMove>, unknown>>

async function preview(mode: 'assertion' | 'phrase' = 'assertion'): Promise<Hook> {
  const h = renderHook(() => useAccountMove(mode))
  if (mode === 'assertion') {
    act(() => h.result.current.loadFromCredential())
  } else {
    act(() => h.result.current.onWordsChange(Array(24).fill('abandon')))
    act(() => h.result.current.submitPhrase())
  }
  await waitFor(() => expect(['preview', 'error', 'empty']).toContain(h.result.current.phase.kind))
  return h
}

const blockerOf = (h: Hook) =>
  h.result.current.phase.kind === 'preview' ? h.result.current.phase.connectBlocker : 'no preview'

beforeEach(() => {
  vi.clearAllMocks()
  m.sourceKey = null
  m.gate.mockResolvedValue({ kind: 'clear' })
})
afterEach(() => {
  cleanup()
  vi.unstubAllEnvs()
})

describe('useAccountMove app check, with Connect', () => {
  beforeEach(() => vi.stubEnv('VITE_ZS_CONNECT', '1'))

  it('checks the old account from the auxiliary slot, under its own credential', async () => {
    const h = await preview()
    expect(m.gate).toHaveBeenCalledWith({
      client,
      mainAddress: SOURCE,
      credentialId: 'credA',
      slot: 'auxiliary',
    })
    expect(blockerOf(h)).toBeNull()
  })

  it('carries a blocked result into the preview, without a retry, and confirm does nothing', async () => {
    m.gate.mockResolvedValue({
      kind: 'blocked',
      apps: [{ origin: 'https://a.example' }],
      message: 'Switch a.example off first.',
      action: null,
    })
    const h = await preview()
    expect(blockerOf(h)).toEqual({ message: 'Switch a.example off first.', retryable: false })
    act(() => h.result.current.confirm())
    await new Promise((r) => setTimeout(r, 10))
    expect(h.result.current.phase.kind).toBe('preview')
    expect(m.registerPasskey).not.toHaveBeenCalled()
    expect(m.algorandSweep).not.toHaveBeenCalled()
  })

  it('carries an unreadable result with a retry, and clears it when the retry reads clear', async () => {
    m.gate.mockResolvedValueOnce({
      kind: 'unreadable',
      message: 'Couldn’t check.',
      retryable: true,
    })
    const h = await preview()
    expect(blockerOf(h)).toEqual({ message: 'Couldn’t check.', retryable: true })
    expect(h.result.current.connectChecking).toBe(false)
    let answer: (r: unknown) => void = () => {}
    m.gate.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)))
    act(() => h.result.current.retryConnectCheck())
    await waitFor(() => expect(h.result.current.connectChecking).toBe(true))
    await act(async () => answer({ kind: 'clear' }))
    await waitFor(() => expect(blockerOf(h)).toBeNull())
    expect(h.result.current.connectChecking).toBe(false)
    expect(m.gate).toHaveBeenCalledTimes(2)
    expect(m.gate.mock.calls[1][0]).toMatchObject({ slot: 'auxiliary', credentialId: 'credA' })
  })

  it('makes one check for two retries at once', async () => {
    m.gate.mockResolvedValueOnce({
      kind: 'unreadable',
      message: 'Couldn’t check.',
      retryable: true,
    })
    const h = await preview()
    let answer: (r: unknown) => void = () => {}
    m.gate.mockReturnValue(new Promise((resolve) => (answer = resolve)))
    act(() => h.result.current.retryConnectCheck())
    await waitFor(() => expect(h.result.current.connectChecking).toBe(true))
    act(() => h.result.current.retryConnectCheck())
    await act(async () => answer({ kind: 'clear' }))
    await waitFor(() => expect(h.result.current.connectChecking).toBe(false))
    expect(m.gate).toHaveBeenCalledTimes(2)
  })

  // The user went back and loaded another account while the retry was out:
  // its answer is about the first account, and the preview is the second's.
  it('drops a retry’s answer once the preview is another account’s', async () => {
    m.gate.mockResolvedValueOnce({
      kind: 'unreadable',
      message: 'Couldn’t check.',
      retryable: true,
    })
    const h = await preview()
    let answer: (r: unknown) => void = () => {}
    m.gate.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)))
    act(() => h.result.current.retryConnectCheck())
    await waitFor(() => expect(h.result.current.connectChecking).toBe(true))

    act(() => h.result.current.goToEnterSource())
    m.sourceKey = OTHER_SOURCE_KEY
    m.gate.mockResolvedValueOnce({
      kind: 'blocked',
      apps: [{ origin: 'https://b.example' }],
      message: 'Switch b.example off first.',
      action: null,
    })
    act(() => h.result.current.loadFromCredential())
    await waitFor(() =>
      expect(blockerOf(h)).toEqual({ message: 'Switch b.example off first.', retryable: false }),
    )

    await act(async () => answer({ kind: 'clear' }))
    await waitFor(() => expect(h.result.current.connectChecking).toBe(false))
    expect(blockerOf(h)).toEqual({ message: 'Switch b.example off first.', retryable: false })
  })

  it('keeps an unreadable result that cannot change without a retry', async () => {
    m.gate.mockResolvedValue({ kind: 'unreadable', message: 'Start again.', retryable: false })
    const h = await preview()
    expect(blockerOf(h)).toEqual({ message: 'Start again.', retryable: false })
  })

  it('holds the move when the check itself throws', async () => {
    m.gate.mockRejectedValue(new Error('chunk failed'))
    const h = await preview()
    expect(blockerOf(h)).toMatchObject({ retryable: true })
  })

  it('does not check on /recover', async () => {
    const h = await preview('phrase')
    expect(m.gate).not.toHaveBeenCalled()
    expect(blockerOf(h)).toBeNull()
  })

  // The mode decides, not whether a credential happens to be known: /recover
  // does not check even when its source is loaded by a passkey.
  it('does not check on /recover even with the source’s credential known', async () => {
    const h = renderHook(() => useAccountMove('phrase'))
    act(() => h.result.current.loadFromCredential())
    await waitFor(() => expect(h.result.current.phase.kind).toBe('preview'))
    expect(m.gate).not.toHaveBeenCalled()
    expect(blockerOf(h)).toBeNull()
  })
})

describe('useAccountMove app check, without Connect', () => {
  beforeEach(() => vi.stubEnv('VITE_ZS_CONNECT', ''))

  it('never reaches the check, and the preview carries no blocker', async () => {
    const h = await preview()
    expect(h.result.current.phase.kind).toBe('preview')
    expect(m.gate).not.toHaveBeenCalled()
    expect(blockerOf(h)).toBeNull()
  })
})
