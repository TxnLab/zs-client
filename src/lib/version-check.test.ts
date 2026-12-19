import { cleanup, renderHook, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  __resetVersionCheckForTests,
  requestVersionCheck,
  useVersionStatus,
  useVersionCheck,
} from './version-check'
import { markDangerousStaleness } from './staleness-store'
import { getDeployedVersion } from './version-server'

// The toast is what we assert on for the cosmetic tier: showNewVersionToast()
// calls sonner's `toast(...)`. Mock the module so we can count calls and
// inspect the options (notably the stable `id`).
const toast = vi.fn()
vi.mock('sonner', () => ({
  toast: (...args: unknown[]) => toast(...args),
}))

// The dangerous tier calls markDangerousStaleness() (a module-level latch).
// Mock it so we can assert the tier fired without touching real global state.
vi.mock('./staleness-store', () => ({
  markDangerousStaleness: vi.fn(),
}))
const markDangerous = vi.mocked(markDangerousStaleness)

// On a server (Vercel) build the poller reads the deployed version via the
// dynamic `getDeployedVersion` server fn (not the static file). Mock it so we
// can drive the observed SHA/fingerprint sequence.
vi.mock('./version-server', () => ({
  getDeployedVersion: vi.fn(),
}))
const versionFn = vi.mocked(getDeployedVersion)

const BAKED = 'baked-sha-aaaa'
const BAKED_FP = 'baked-fp-0000'

// Drive the deployed version the poller observes. Each test sets the sequence of
// commit SHAs and fingerprints; both poll sources (the server fn on a server
// build, the static-file fetch on a static build) read from the same queues.
let deployedShaQueue: (string | null)[]
let deployedFpQueue: (string | null)[]
let fetchMock: ReturnType<typeof vi.fn>
function drain(queue: (string | null)[]): string | null {
  // Repeat the last value once the queue drains, so extra polls keep seeing the
  // most recent deploy (mirrors a stable server that isn't shipping again).
  return queue.length > 1 ? (queue.shift() ?? null) : (queue[0] ?? null)
}

beforeEach(() => {
  __resetVersionCheckForTests()
  toast.mockClear()
  markDangerous.mockClear()
  deployedShaQueue = []
  // Default: the deploy target's fingerprint MATCHES our baked one, so the
  // dangerous tier never fires unless a test opts in by queueing a different
  // fingerprint. This keeps the cosmetic-tier tests focused on the SHA path.
  deployedFpQueue = [BAKED_FP]
  // The hook early-returns under `import.meta.env.DEV`; force the built-deploy
  // path. Vitest runs with DEV=true by default.
  vi.stubEnv('DEV', false)
  vi.stubEnv('VITE_ZS_COMMIT_SHA', BAKED)
  vi.stubEnv('VITE_ZS_COMPAT_FINGERPRINT', BAKED_FP)
  // Server-build poll source (the default: VITE_ZS_STATIC_BUILD unset).
  versionFn.mockReset()
  versionFn.mockImplementation(async () => ({
    commitSha: drain(deployedShaQueue),
    compatFingerprint: drain(deployedFpQueue),
  }))
  // Static-build poll source (only when a test sets VITE_ZS_STATIC_BUILD=1).
  fetchMock = vi.fn(async () => ({
    ok: true,
    json: async () => ({
      commitSha: drain(deployedShaQueue),
      compatFingerprint: drain(deployedFpQueue),
    }),
  }))
  vi.stubGlobal('fetch', fetchMock)
})

afterEach(() => {
  cleanup()
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('useVersionCheck — cosmetic tier (SHA re-notify toast)', () => {
  it('toasts once when the same newer SHA is polled repeatedly', async () => {
    deployedShaQueue = ['newer-sha-bbbb']
    const { rerender } = renderHook(() => useVersionCheck())

    await waitFor(() => expect(toast).toHaveBeenCalledTimes(1))

    // Fire additional visibility-driven checks; the same SHA must not repeat.
    document.dispatchEvent(new Event('visibilitychange'))
    rerender()
    await new Promise((r) => setTimeout(r, 0))

    expect(toast).toHaveBeenCalledTimes(1)
    expect(markDangerous).not.toHaveBeenCalled()
  })

  it('re-notifies when a second, different newer SHA appears', async () => {
    deployedShaQueue = ['newer-sha-bbbb']
    renderHook(() => useVersionCheck())
    await waitFor(() => expect(toast).toHaveBeenCalledTimes(1))

    // Simulate the user dismissing the toast and a fresh deploy landing.
    deployedShaQueue = ['newest-sha-cccc']
    document.dispatchEvent(new Event('visibilitychange'))

    await waitFor(() => expect(toast).toHaveBeenCalledTimes(2))
  })

  it('reads the deployed version via the dynamic server fn on a server build (not the static file)', async () => {
    deployedShaQueue = ['newer-sha-bbbb']
    renderHook(() => useVersionCheck())

    await waitFor(() => expect(versionFn).toHaveBeenCalled())
    // Vercel edge-caches the static version.json, so the server build must not
    // poll it — it goes through the uncacheable server function instead.
    expect(fetchMock).not.toHaveBeenCalled()
    await waitFor(() => expect(toast).toHaveBeenCalledTimes(1))
  })

  it('static build polls the static version.json with a cache-buster (no server fn)', async () => {
    // No server to invoke on the IPFS build → the static file is the source.
    vi.stubEnv('VITE_ZS_STATIC_BUILD', '1')
    deployedShaQueue = ['newer-sha-bbbb']
    renderHook(() => useVersionCheck())

    await waitFor(() => expect(fetchMock).toHaveBeenCalled())
    const url = fetchMock.mock.calls[0][0] as string
    expect(url).toMatch(/^\/version\.json\?/)
    expect(fetchMock).toHaveBeenLastCalledWith(
      expect.any(String),
      expect.objectContaining({ cache: 'no-store' }),
    )
    expect(versionFn).not.toHaveBeenCalled()
  })

  it('never toasts when the deployed SHA equals the baked SHA', async () => {
    deployedShaQueue = [BAKED]
    renderHook(() => useVersionCheck())

    // Give the async check time to resolve; it must stay quiet.
    await new Promise((r) => setTimeout(r, 10))
    document.dispatchEvent(new Event('visibilitychange'))
    await new Promise((r) => setTimeout(r, 10))

    expect(toast).not.toHaveBeenCalled()
    expect(markDangerous).not.toHaveBeenCalled()
  })

  it('passes a stable toast id so re-notifies replace in place', async () => {
    deployedShaQueue = ['newer-sha-bbbb']
    renderHook(() => useVersionCheck())

    await waitFor(() => expect(toast).toHaveBeenCalledTimes(1))
    expect(toast).toHaveBeenLastCalledWith(
      expect.any(String),
      expect.objectContaining({ id: 'new-version' }),
    )
  })
})

describe('useVersionCheck — dangerous tier (compat fingerprint)', () => {
  it('raises the dangerous state and does NOT toast when the fingerprint differs', async () => {
    // A fingerprint change also changes the SHA (the realistic case); the
    // dangerous tier must win and suppress the toast.
    deployedFpQueue = ['newer-fp-1111']
    deployedShaQueue = ['newer-sha-bbbb']
    renderHook(() => useVersionCheck())

    await waitFor(() => expect(markDangerous).toHaveBeenCalledTimes(1))
    // Let any (incorrect) toast path resolve — it must not have fired.
    await new Promise((r) => setTimeout(r, 10))
    expect(toast).not.toHaveBeenCalled()
  })

  it('does not raise the dangerous state when the fingerprint matches (SHA-only deploy)', async () => {
    deployedFpQueue = [BAKED_FP]
    deployedShaQueue = ['newer-sha-bbbb']
    renderHook(() => useVersionCheck())

    await waitFor(() => expect(toast).toHaveBeenCalledTimes(1))
    expect(markDangerous).not.toHaveBeenCalled()
  })
})

// The Settings "Version" row reads the poller's latest SHA comparison and asks
// it for a fresh check on open — no second poller.
function renderPoller() {
  return renderHook(() => {
    useVersionCheck()
    return useVersionStatus()
  })
}

describe('useVersionCheck — newer-build store + on-demand check', () => {
  it('reports a newer build when the deployed SHA differs from the baked one', async () => {
    deployedShaQueue = ['newer-sha-bbbb']
    const { result } = renderPoller()
    await waitFor(() => expect(result.current).toBe('newer'))
  })

  it('reports current when the deployed SHA equals the baked one', async () => {
    deployedShaQueue = [BAKED]
    const { result } = renderPoller()
    await waitFor(() => expect(versionFn).toHaveBeenCalledTimes(1))
    await new Promise((r) => setTimeout(r, 10))
    expect(result.current).toBe('current')
  })

  it('stays unknown on a null deployed SHA (fail-closed, never claims current)', async () => {
    deployedShaQueue = [null]
    const { result } = renderPoller()
    await waitFor(() => expect(versionFn).toHaveBeenCalledTimes(1))
    await new Promise((r) => setTimeout(r, 10))
    expect(result.current).toBe('unknown')
  })

  it('an older check landing after a newer one cannot overwrite its answer', async () => {
    type Payload = { commitSha: string | null; compatFingerprint: string | null }
    const resolvers: ((p: Payload) => void)[] = []
    versionFn.mockImplementation(() => new Promise<Payload>((r) => resolvers.push(r)))
    const { result } = renderPoller()
    await waitFor(() => expect(resolvers).toHaveLength(1))
    requestVersionCheck()
    await waitFor(() => expect(resolvers).toHaveLength(2))

    // The newer-issued check (Settings) lands first and sees the new deploy…
    resolvers[1]({ commitSha: 'newer-sha-bbbb', compatFingerprint: BAKED_FP })
    await waitFor(() => expect(result.current).toBe('newer'))
    // …then the older in-flight check lands with the pre-deploy SHA.
    resolvers[0]({ commitSha: BAKED, compatFingerprint: BAKED_FP })
    await new Promise((r) => setTimeout(r, 10))
    expect(result.current).toBe('newer')
  })

  it('keeps the last definite answer when a later check returns null', async () => {
    deployedShaQueue = ['newer-sha-bbbb', null]
    const { result } = renderPoller()
    await waitFor(() => expect(result.current).toBe('newer'))
    requestVersionCheck()
    await waitFor(() => expect(versionFn).toHaveBeenCalledTimes(2))
    await new Promise((r) => setTimeout(r, 10))
    expect(result.current).toBe('newer')
  })

  it('clears when a later definite check matches the baked SHA again (rollback)', async () => {
    deployedShaQueue = ['newer-sha-bbbb', BAKED]
    const { result } = renderPoller()
    await waitFor(() => expect(result.current).toBe('newer'))
    requestVersionCheck()
    await waitFor(() => expect(result.current).toBe('current'))
  })

  it('does not mirror the dangerous tier (it has its own latch)', async () => {
    deployedShaQueue = ['newer-sha-bbbb']
    deployedFpQueue = ['newer-fp-1111']
    const { result } = renderPoller()
    await waitFor(() => expect(markDangerous).toHaveBeenCalledTimes(1))
    expect(result.current).toBe('unknown')
  })

  it('requestVersionCheck runs the mounted check, and is a no-op once unmounted', async () => {
    deployedShaQueue = [BAKED]
    const { unmount } = renderPoller()
    await waitFor(() => expect(versionFn).toHaveBeenCalledTimes(1))
    requestVersionCheck()
    await waitFor(() => expect(versionFn).toHaveBeenCalledTimes(2))
    unmount()
    requestVersionCheck()
    await new Promise((r) => setTimeout(r, 10))
    expect(versionFn).toHaveBeenCalledTimes(2)
  })

  it('requestVersionCheck is a no-op on a preview build', async () => {
    vi.stubEnv('VITE_ZS_VERCEL_ENV', 'preview')
    deployedShaQueue = ['newer-sha-bbbb']
    const { result } = renderPoller()
    requestVersionCheck()
    await new Promise((r) => setTimeout(r, 10))
    expect(versionFn).not.toHaveBeenCalled()
    expect(result.current).toBe('unknown')
  })

  it('requestVersionCheck is a no-op when the baked SHA is missing', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.stubEnv('VITE_ZS_COMMIT_SHA', '')
    deployedShaQueue = ['newer-sha-bbbb']
    const { result } = renderPoller()
    requestVersionCheck()
    await new Promise((r) => setTimeout(r, 10))
    expect(versionFn).not.toHaveBeenCalled()
    expect(result.current).toBe('unknown')
  })
})

describe('useVersionCheck — Vercel preview deploys', () => {
  it('never toasts or raises the dangerous state on a preview build', async () => {
    // A preview compares its baked SHA/fingerprint against the PRODUCTION Edge
    // Config marker, which essentially never matches — so both tiers would
    // otherwise fire. The preview guard must suppress them entirely.
    vi.stubEnv('VITE_ZS_VERCEL_ENV', 'preview')
    deployedShaQueue = ['newer-sha-bbbb']
    deployedFpQueue = ['newer-fp-1111']

    renderHook(() => useVersionCheck())
    // Drive the initial + a visibility-triggered check, then let both settle.
    document.dispatchEvent(new Event('visibilitychange'))
    await new Promise((r) => setTimeout(r, 10))

    expect(toast).not.toHaveBeenCalled()
    expect(markDangerous).not.toHaveBeenCalled()
    expect(versionFn).not.toHaveBeenCalled()
  })
})

describe('useVersionCheck — dev-visible baked-value hardening', () => {
  it('logs an error and disables everything when the baked SHA is missing', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.stubEnv('VITE_ZS_COMMIT_SHA', '')
    deployedShaQueue = ['newer-sha-bbbb']
    deployedFpQueue = ['newer-fp-1111']

    renderHook(() => useVersionCheck())
    await new Promise((r) => setTimeout(r, 10))

    expect(error).toHaveBeenCalledWith(expect.stringContaining('no baked commit SHA'))
    expect(toast).not.toHaveBeenCalled()
    expect(markDangerous).not.toHaveBeenCalled()
  })

  it('logs an error for a missing baked fingerprint but still runs the SHA toast path', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.stubEnv('VITE_ZS_COMPAT_FINGERPRINT', '')
    deployedShaQueue = ['newer-sha-bbbb']
    deployedFpQueue = ['newer-fp-1111']

    renderHook(() => useVersionCheck())

    await waitFor(() => expect(toast).toHaveBeenCalledTimes(1))
    expect(error).toHaveBeenCalledWith(expect.stringContaining('no baked compat fingerprint'))
    // Fingerprint tier is disabled, so a differing deployed fingerprint must
    // NOT trip the dangerous state.
    expect(markDangerous).not.toHaveBeenCalled()
  })
})
