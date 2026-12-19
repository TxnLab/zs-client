/* @vitest-environment jsdom */
import { useState, type ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { Nfd } from '@txnlab/nfd-sdk/lookup'

import type { RoutableNode } from '../../algorand/operators'

const OWNER_ADDR = 'A'.repeat(58)
const ABBREVIATED = 'AAAA…AAAA' // abbreviateAddress(OWNER_ADDR)

const resolve = vi.fn<(id: bigint, opts: unknown) => Promise<Nfd>>()
const resolveAddress = vi.fn<(addr: string, opts: unknown) => Promise<Nfd | null>>()
const rows = vi.fn<() => Array<{ operator: RoutableNode }>>()

// The whole catalog hook: RoutingSection reads only these three fields, and a
// real one would reach algod under jsdom.
vi.mock('../../operators/catalog', () => ({
  useOperatorCatalog: () => ({
    rows: rows(),
    hasResolvedOnce: true,
    isProbingOperators: false,
  }),
}))

vi.mock('../../operators/routing-prefs', () => ({
  REQUIRE_TEE_SETTING_LABEL: 'Only use attested nodes',
  useRoutingSort: () => '',
  useFavoriteOperators: () => new Set<bigint>(),
  useOnlyFavorites: () => false,
  useAllowStaging: () => false,
  useRequireTee: () => false,
  useUnifyEquivalentModels: () => false,
  setRoutingSort: vi.fn(),
  setOnlyFavorites: vi.fn(),
  setAllowStaging: vi.fn(),
  setRequireTee: vi.fn(),
  setUnifyEquivalentModels: vi.fn(),
  toggleFavoriteOperator: vi.fn(),
}))

vi.mock('../../algorand/nfd-resolver', () => ({
  getNfdResolver: () => ({ resolve, resolveAddress }),
  getNfdProfileUrl: (name: string) => `https://nfd.example/name/${name}`,
}))

import { RoutingSection } from './routing-section'

function node(overrides: Partial<RoutableNode> = {}): RoutableNode {
  return {
    id: 1n,
    nodeId: 1n,
    ownerAddr: OWNER_ADDR,
    signingAddr: 'B'.repeat(58),
    signingPubKey: new Uint8Array(32),
    nfdAppId: 0n,
    baseUrl: 'https://node.example',
    ...overrides,
  }
}

function Wrapper({ children }: { children: ReactNode }) {
  const [client] = useState(
    () => new QueryClient({ defaultOptions: { queries: { retry: false } } }),
  )
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>
}

beforeEach(() => {
  resolve.mockReset()
  resolveAddress.mockReset().mockResolvedValue(null)
  rows.mockReset().mockReturnValue([{ operator: node() }])
})

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
})

describe('RoutingSection favourite-operator rows', () => {
  // The row is the only NFD surface outside the shared label component, so it
  // is the one that can silently stop passing the owner address.
  it('names an operator with no nfdAppId from a reverse lookup on its FULL owner address', async () => {
    resolveAddress.mockResolvedValue({ name: 'owner.algo', appID: 456 })

    render(
      <Wrapper>
        <RoutingSection />
      </Wrapper>,
    )

    await waitFor(() =>
      expect(screen.getByTestId('settings-routing-favorite-name').textContent).toBe('owner.algo'),
    )
    // The full 58-char address, never `abbreviateAddress(...)` — a truncated
    // one comes back empty forever and reads as "this operator has no NFD".
    expect(resolveAddress).toHaveBeenCalledWith(OWNER_ADDR, { view: 'full' })
    expect(resolve).not.toHaveBeenCalled()

    const link = screen.getByTestId('settings-routing-favorite-name')
    expect(link.tagName).toBe('A')
    expect(link.getAttribute('href')).toBe('https://nfd.example/name/owner.algo')
    // The star's label follows the resolved name, not the address.
    expect(screen.getByTestId('settings-routing-favorite-toggle').getAttribute('aria-label')).toBe(
      'Favorite owner.algo',
    )
  })

  it('takes the forward route when the operator has an nfdAppId', async () => {
    rows.mockReturnValue([{ operator: node({ nfdAppId: 555n }) }])
    resolve.mockResolvedValue({ name: 'belt.algo', appID: 555 })

    render(
      <Wrapper>
        <RoutingSection />
      </Wrapper>,
    )

    await waitFor(() =>
      expect(screen.getByTestId('settings-routing-favorite-name').textContent).toBe('belt.algo'),
    )
    expect(resolve).toHaveBeenCalledWith(555n, { view: 'full' })
    expect(resolveAddress).not.toHaveBeenCalled()
  })

  it('falls back to the abbreviated owner address when neither route resolves', async () => {
    render(
      <Wrapper>
        <RoutingSection />
      </Wrapper>,
    )

    await waitFor(() => expect(resolveAddress).toHaveBeenCalled())
    const el = screen.getByTestId('settings-routing-favorite-name')
    expect(el.tagName).toBe('SPAN')
    expect(el.textContent).toBe(ABBREVIATED)
  })
})
