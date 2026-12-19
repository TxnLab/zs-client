/* @vitest-environment jsdom */
import { useState, type ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { renderHook, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { Nfd } from '@txnlab/nfd-sdk/lookup'

const resolve = vi.fn<(id: bigint, opts: unknown) => Promise<Nfd>>()
const resolveAddress = vi.fn<(addr: string, opts: unknown) => Promise<Nfd | null>>()
const getNfdResolver =
  vi.fn<() => { resolve: typeof resolve; resolveAddress: typeof resolveAddress } | null>()

vi.mock('../algorand/nfd-resolver.ts', () => ({
  getNfdResolver: () => getNfdResolver(),
}))

import { useOperatorNfd } from './use-operator-nfd'

// One client shared by every hook in a single test, so cache-sharing between
// two operators is observable — and returned, so a test can read the exact
// cache slots rather than inferring them from which value came back.
function makeWrapper(): [(props: { children: ReactNode }) => ReactNode, QueryClient] {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  function Shared({ children }: { children: ReactNode }) {
    return <QueryClientProvider client={client}>{children}</QueryClientProvider>
  }
  return [Shared, client]
}

function Wrapper({ children }: { children: ReactNode }) {
  const [client] = useState(
    () => new QueryClient({ defaultOptions: { queries: { retry: false } } }),
  )
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>
}

const NFD: Nfd = { name: 'belt.algo', appID: 123 }
const REVERSE_NFD: Nfd = { name: 'owner.algo', appID: 456 }
const ADDR_A = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'
const ADDR_B = 'BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB'

beforeEach(() => {
  resolve.mockReset()
  resolveAddress.mockReset()
  getNfdResolver.mockReset()
  getNfdResolver.mockReturnValue({ resolve, resolveAddress })
})

afterEach(() => {
  vi.clearAllMocks()
})

describe('useOperatorNfd', () => {
  it('stays disabled and never calls the resolver when nfdAppId is 0n and no owner address is given', () => {
    const { result } = renderHook(() => useOperatorNfd(0n), { wrapper: Wrapper })
    expect(result.current.fetchStatus).toBe('idle')
    expect(result.current.data).toBeUndefined()
    expect(resolve).not.toHaveBeenCalled()
    expect(resolveAddress).not.toHaveBeenCalled()
  })

  it('stays disabled when the resolver is null (e.g. localnet)', () => {
    getNfdResolver.mockReturnValue(null)
    const { result } = renderHook(() => useOperatorNfd(42n), { wrapper: Wrapper })
    expect(result.current.fetchStatus).toBe('idle')
    expect(result.current.data).toBeUndefined()
  })

  it('round-trips a non-zero id through the resolver and returns the Nfd', async () => {
    resolve.mockResolvedValue(NFD)
    const { result } = renderHook(() => useOperatorNfd(123n), { wrapper: Wrapper })
    await waitFor(() => expect(result.current.isSuccess).toBe(true))
    expect(result.current.data).toEqual(NFD)
    expect(resolve).toHaveBeenCalledWith(123n, { view: 'full' })
  })

  it('collapses a resolution failure to null', async () => {
    resolve.mockRejectedValue(new Error('not found'))
    const { result } = renderHook(() => useOperatorNfd(999n), { wrapper: Wrapper })
    await waitFor(() => expect(result.current.isSuccess).toBe(true))
    expect(result.current.data).toBeNull()
  })

  describe('reverse lookup on the owner address', () => {
    it('resolves the owner address when nfdAppId is 0n', async () => {
      resolveAddress.mockResolvedValue(REVERSE_NFD)
      const { result } = renderHook(() => useOperatorNfd(0n, ADDR_A), { wrapper: Wrapper })
      await waitFor(() => expect(result.current.isSuccess).toBe(true))
      expect(result.current.data).toEqual(REVERSE_NFD)
      expect(resolveAddress).toHaveBeenCalledWith(ADDR_A, { view: 'full' })
      expect(resolve).not.toHaveBeenCalled()
    })

    // The rule the feature is scoped by: a set-but-broken app id is the
    // operator's own wrong claim, not a blank to fill from elsewhere.
    it('never reverse-looks-up when nfdAppId is set, even if the forward resolve fails', async () => {
      resolve.mockRejectedValue(new Error('not found'))
      const { result } = renderHook(() => useOperatorNfd(123n, ADDR_A), { wrapper: Wrapper })
      await waitFor(() => expect(result.current.isSuccess).toBe(true))
      expect(result.current.data).toBeNull()
      expect(resolve).toHaveBeenCalledWith(123n, { view: 'full' })
      expect(resolveAddress).not.toHaveBeenCalled()
    })

    it('prefers the forward route when nfdAppId is set and an owner address is also given', async () => {
      resolve.mockResolvedValue(NFD)
      const { result } = renderHook(() => useOperatorNfd(123n, ADDR_A), { wrapper: Wrapper })
      await waitFor(() => expect(result.current.isSuccess).toBe(true))
      expect(result.current.data).toEqual(NFD)
      expect(resolveAddress).not.toHaveBeenCalled()
    })

    it('settles a null (address has no linked NFD) as success data, not an error', async () => {
      resolveAddress.mockResolvedValue(null)
      const { result } = renderHook(() => useOperatorNfd(0n, ADDR_A), { wrapper: Wrapper })
      await waitFor(() => expect(result.current.isSuccess).toBe(true))
      expect(result.current.data).toBeNull()
      expect(result.current.isError).toBe(false)
      expect(resolveAddress).toHaveBeenCalledTimes(1)
    })

    // The stale window is what makes a nameless operator cost one reverse-index
    // read rather than one per mount — two components naming the same operator
    // is the normal case, not an edge one.
    it('serves a second mount for the same address from cache, without a second read', async () => {
      resolveAddress.mockResolvedValue(REVERSE_NFD)
      const [wrapper] = makeWrapper()
      const first = renderHook(() => useOperatorNfd(0n, ADDR_A), { wrapper })
      await waitFor(() => expect(first.result.current.isSuccess).toBe(true))
      const second = renderHook(() => useOperatorNfd(0n, ADDR_A), { wrapper })
      await waitFor(() => expect(second.result.current.isSuccess).toBe(true))
      expect(second.result.current.data).toEqual(REVERSE_NFD)
      expect(resolveAddress).toHaveBeenCalledTimes(1)
    })

    it('collapses a reverse-lookup failure to null', async () => {
      resolveAddress.mockRejectedValue(new Error('bad address'))
      const { result } = renderHook(() => useOperatorNfd(0n, ADDR_A), { wrapper: Wrapper })
      await waitFor(() => expect(result.current.isSuccess).toBe(true))
      expect(result.current.data).toBeNull()
    })

    it('stays disabled on a network with no registry', () => {
      getNfdResolver.mockReturnValue(null)
      const { result } = renderHook(() => useOperatorNfd(0n, ADDR_A), { wrapper: Wrapper })
      expect(result.current.fetchStatus).toBe('idle')
      expect(result.current.data).toBeUndefined()
      expect(resolveAddress).not.toHaveBeenCalled()
    })

    it('stays disabled when the owner address is an empty string', () => {
      const { result } = renderHook(() => useOperatorNfd(0n, ''), { wrapper: Wrapper })
      expect(result.current.fetchStatus).toBe('idle')
      expect(resolveAddress).not.toHaveBeenCalled()
    })

    // Every 0n operator used to be disabled, so nothing pinned that the two
    // routes — and two different owners — occupy distinct cache entries.
    it('keys two different owner addresses separately', async () => {
      resolveAddress.mockImplementation(async (addr) =>
        addr === ADDR_A ? REVERSE_NFD : { name: 'other.algo', appID: 789 },
      )
      const [wrapper, client] = makeWrapper()
      const a = renderHook(() => useOperatorNfd(0n, ADDR_A), { wrapper })
      const b = renderHook(() => useOperatorNfd(0n, ADDR_B), { wrapper })
      await waitFor(() => expect(a.result.current.isSuccess).toBe(true))
      await waitFor(() => expect(b.result.current.isSuccess).toBe(true))
      expect(a.result.current.data).toEqual(REVERSE_NFD)
      expect(b.result.current.data).toEqual({ name: 'other.algo', appID: 789 })
      expect(resolveAddress).toHaveBeenCalledTimes(2)
      expect(client.getQueryData(['nfd', 'addr', ADDR_A])).toEqual(REVERSE_NFD)
      expect(client.getQueryData(['nfd', 'addr', ADDR_B])).toEqual({
        name: 'other.algo',
        appID: 789,
      })
    })

    // Asserts the KEY SHAPE, not just that the two values differ: a flat
    // `['nfd', <addr|id>]` key happens to work only because an address never
    // spells a decimal app id, which is agreement by coincidence.
    it('files the two routes under separately namespaced cache keys', async () => {
      resolveAddress.mockResolvedValue(REVERSE_NFD)
      resolve.mockResolvedValue(NFD)
      const [wrapper, client] = makeWrapper()
      const rev = renderHook(() => useOperatorNfd(0n, ADDR_A), { wrapper })
      await waitFor(() => expect(rev.result.current.isSuccess).toBe(true))
      const fwd = renderHook(() => useOperatorNfd(123n, ADDR_A), { wrapper })
      await waitFor(() => expect(fwd.result.current.isSuccess).toBe(true))
      expect(fwd.result.current.data).toEqual(NFD)
      expect(resolve).toHaveBeenCalledTimes(1)
      expect(client.getQueryData(['nfd', 'addr', ADDR_A])).toEqual(REVERSE_NFD)
      expect(client.getQueryData(['nfd', 'app', '123'])).toEqual(NFD)
    })
  })
})
