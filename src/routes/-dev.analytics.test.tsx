/* @vitest-environment jsdom */
import { useState, type FunctionComponent, type ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import {
  RouterProvider,
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
} from '@tanstack/react-router'
import type { Nfd } from '@txnlab/nfd-sdk/lookup'
import type { UseQueryResult } from '@tanstack/react-query'

import { makeNodeContractRecord } from '../operators/analytics.test.ts'
import { currentDayIndex } from '../operators/analytics.ts'
import type { CatalogRow } from '../operators/catalog.ts'
import { setAllowStaging } from '../operators/routing-prefs.ts'
import type { ModelInfo } from '../stream/operator-details.ts'
import type {
  NodeContractEntry,
  OperatorContractEntry,
  OperatorContractRecord,
} from '../algorand/operator-records.ts'

const OWNER_ADDR = 'A'.repeat(58)

function makeOperatorContractRecord(
  overrides: Partial<OperatorContractRecord> = {},
): OperatorContractRecord {
  return {
    owner: OWNER_ADDR,
    status: 1,
    nfdAppId: 0n,
    nextNodeId: 1n,
    liveNodeCount: 0n,
    lastActivityAt: 0n,
    ticketsOpened: 0n,
    ticketsSettled: 0n,
    ticketsLapsedSettled: 0n,
    ticketsRefundedInactive: 0n,
    totalRefundedInactiveUsdc: 0n,
    ticketsProtested: 0n,
    totalProtestedUsdc: 0n,
    ticketsFrozenDispute: 0n,
    totalFrozenDisputeUsdc: 0n,
    latencyTotalMs: 0n,
    latencyEwmaMs: 0n,
    totalRevenueGross: 0n,
    bucketsLastDay: 0n,
    revenueBuckets: Array.from(
      { length: 30 },
      () => 0n,
    ) as unknown as OperatorContractRecord['revenueBuckets'],
    totalInputTokens: 0n,
    outputUnits: [0n, 0n, 0n, 0n, 0n, 0n, 0n, 0n],
    tokensPerSecEwma: 0n,
    usdcEscrowed: 0n,
    ticketsResolvedAdmin: 0,
    totalResolvedUsdc: 0n,
    reservedSlots: new Uint8Array(14),
    latencySamples: 0n,
    ...overrides,
  }
}

const listOperatorContractRecords = vi.fn<() => Promise<OperatorContractEntry[]>>()
const listNodeContractRecords = vi.fn<() => Promise<NodeContractEntry[]>>()
const useOperatorNfd =
  vi.fn<(id: bigint, ownerAddr?: string) => Partial<UseQueryResult<Nfd | null>>>()
const useOperatorCatalog = vi.fn<() => { rows: CatalogRow[] }>()
const fetchEscrowUserCount = vi.fn<() => Promise<number>>()

vi.mock('../algorand/operator-records', () => ({
  listOperatorContractRecords: () => listOperatorContractRecords(),
  listNodeContractRecords: () => listNodeContractRecords(),
}))

// The Users tile is backed by a GraphQL read; mock it for the same reason as
// the catalog hook below — no network under jsdom.
vi.mock('../algorand/user-count', () => ({
  fetchEscrowUserCount: () => fetchEscrowUserCount(),
}))

// Forwards BOTH arguments on purpose: an adapter that drops the second one
// makes every `toHaveBeenCalledWith` below structurally unable to fail on a
// missing or truncated owner address.
vi.mock('../operators/use-operator-nfd', () => ({
  useOperatorNfd: (id: bigint, ownerAddr?: string) => useOperatorNfd(id, ownerAddr),
}))

// Pin the NFD profile URL so the name-link assertion doesn't depend on which
// network the test environment resolves to; the real per-network host mapping
// is covered by nfd-resolver.test.ts.
vi.mock('../algorand/nfd-resolver', async () => {
  const actual = await vi.importActual<typeof import('../algorand/nfd-resolver')>(
    '../algorand/nfd-resolver',
  )
  return { ...actual, getNfdProfileUrl: (name: string) => `https://nfd.example/name/${name}` }
})

// The analytics page calls useOperatorCatalog() to probe each node's
// /v1/zs/details for the model list. Mock it: the real hook reads the chain
// + dials node endpoints, neither available under jsdom. Default to an empty
// catalog; the model-surface test supplies rows.
vi.mock('../operators/catalog', () => ({
  useOperatorCatalog: () => useOperatorCatalog(),
}))

import { Route } from './dev.analytics'

const AnalyticsPage = (Route.options as { component: FunctionComponent }).component

function Wrapper({ children }: { children: ReactNode }) {
  const [client] = useState(
    () =>
      new QueryClient({
        defaultOptions: { queries: { retry: false, staleTime: Infinity } },
      }),
  )
  const [router] = useState(() => {
    const rootRoute = createRootRoute({ component: Outlet })
    const indexRoute = createRoute({
      getParentRoute: () => rootRoute,
      path: '/',
      component: () => <>{children}</>,
    })
    const chatRoute = createRoute({
      getParentRoute: () => rootRoute,
      path: '/chat',
      component: () => <div>chat</div>,
    })
    return createRouter({
      routeTree: rootRoute.addChildren([indexRoute, chatRoute]),
      history: createMemoryHistory({ initialEntries: ['/'] }),
      defaultPreload: false,
    })
  })
  return (
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>
  )
}

async function mount() {
  await act(async () => {
    render(
      <Wrapper>
        <AnalyticsPage />
      </Wrapper>,
    )
  })
}

// Per-node metrics live behind a modal (Radix unmounts the content while
// closed), so any per-node assertion has to open it first.
async function openNodes() {
  const trigger = await screen.findByTestId('analytics-nodes-trigger')
  await act(async () => {
    trigger.click()
  })
}

beforeEach(() => {
  listOperatorContractRecords.mockReset()
  listNodeContractRecords.mockReset()
  // Default: no node boxes. Tests that exercise the per-node breakdown
  // override this with a populated list.
  listNodeContractRecords.mockResolvedValue([])
  useOperatorNfd.mockReset()
  // Default: empty catalog (no model probes). The model-surface test supplies
  // rows.
  useOperatorCatalog.mockReset()
  useOperatorCatalog.mockReturnValue({ rows: [] })
  // Default: a resolved opt-in count. The Users tests override it.
  fetchEscrowUserCount.mockReset()
  fetchEscrowUserCount.mockResolvedValue(0)
})

afterEach(() => {
  // Unmount the prior render — the global setup doesn't auto-cleanup, so
  // without this each test's DOM leaks into the next (only matters once a
  // test asserts the *absence* of an element).
  cleanup()
  vi.clearAllMocks()
})

describe('AnalyticsPage NFD identity', () => {
  it('renders the operator card with a fallback avatar when no NFD resolves', async () => {
    listOperatorContractRecords.mockResolvedValue([
      { id: 1n, record: makeOperatorContractRecord({ nfdAppId: 0n }) },
    ])
    useOperatorNfd.mockReturnValue({ data: undefined })

    await mount()

    const card = await screen.findByTestId('analytics-operator-card')
    expect(card).toBeTruthy()
    expect(screen.getByTestId('operator-avatar-fallback')).toBeTruthy()
    expect(screen.queryByTestId('analytics-operator-nfd-name')).toBeNull()
    // The FULL owner address, never the abbreviated `ownerShort` the header
    // prints — a truncated address reaches the reverse index and comes back
    // empty forever, which is indistinguishable from "no NFD".
    expect(useOperatorNfd).toHaveBeenCalledWith(0n, OWNER_ADDR)
  })

  it('renders the NFD name — linked to its profile — and the avatar image when an NFD resolves', async () => {
    listOperatorContractRecords.mockResolvedValue([
      { id: 2n, record: makeOperatorContractRecord({ nfdAppId: 555n }) },
    ])
    useOperatorNfd.mockReturnValue({
      data: {
        name: 'belt.algo',
        properties: { userDefined: { avatar: 'ipfs://QmCID' } },
      } as Nfd,
    })

    await mount()

    await waitFor(() => expect(screen.getByTestId('analytics-operator-nfd-name')).toBeTruthy())
    const nfdName = screen.getByTestId('analytics-operator-nfd-name')
    expect(nfdName.textContent).toBe('belt.algo')
    expect(nfdName.tagName).toBe('A')
    expect(nfdName.getAttribute('href')).toBe('https://nfd.example/name/belt.algo')
    expect(nfdName.getAttribute('target')).toBe('_blank')
    const img = screen.getByTestId('operator-avatar-img') as HTMLImageElement
    expect(img.src).toBe('https://images.nf.domains/ipfs/QmCID')
    expect(useOperatorNfd).toHaveBeenCalledWith(555n, OWNER_ADDR)
  })
})

describe('AnalyticsPage users tile', () => {
  it('renders the user count', async () => {
    listOperatorContractRecords.mockResolvedValue([
      { id: 1n, record: makeOperatorContractRecord() },
    ])
    useOperatorNfd.mockReturnValue({ data: undefined })
    fetchEscrowUserCount.mockResolvedValue(1240)

    await mount()

    await waitFor(() => expect(screen.getByTestId('analytics-users').textContent).toBe('1,240'))
  })

  it('renders a real zero rather than collapsing it into the em-dash', async () => {
    // The query resolves a bare number, so a truthiness check on `data` would
    // turn "nobody has opted in yet" into the same tile as "the read failed".
    listOperatorContractRecords.mockResolvedValue([
      { id: 1n, record: makeOperatorContractRecord() },
    ])
    useOperatorNfd.mockReturnValue({ data: undefined })
    fetchEscrowUserCount.mockResolvedValue(0)

    await mount()

    await waitFor(() => expect(screen.getByTestId('analytics-users').textContent).toBe('0'))
  })

  it('falls back to an em-dash when the user-count read fails, keeping the rest of the page', async () => {
    listOperatorContractRecords.mockResolvedValue([
      { id: 1n, record: makeOperatorContractRecord() },
    ])
    useOperatorNfd.mockReturnValue({ data: undefined })
    fetchEscrowUserCount.mockRejectedValue(new Error('gql unreachable'))

    await mount()

    // The operator card still renders and no page-level error is surfaced — the
    // users read is non-fatal, exactly like the node-box read.
    expect(await screen.findByTestId('analytics-operator-card')).toBeTruthy()
    expect(screen.queryByTestId('analytics-error')).toBeNull()
    await waitFor(() => expect(screen.getByTestId('analytics-users').textContent).toBe('—'))
  })
})

describe('AnalyticsPage node breakdown', () => {
  it('reveals per-node rows for the operator when the nodes section is expanded', async () => {
    listOperatorContractRecords.mockResolvedValue([
      { id: 1n, record: makeOperatorContractRecord({ liveNodeCount: 2n }) },
    ])
    listNodeContractRecords.mockResolvedValue([
      { operatorId: 1n, nodeId: 1n, record: makeNodeContractRecord({ ticketsSettled: 5n }) },
      { operatorId: 1n, nodeId: 2n, record: makeNodeContractRecord({ ticketsSettled: 3n }) },
    ])
    useOperatorNfd.mockReturnValue({ data: undefined })

    await mount()

    const trigger = await screen.findByTestId('analytics-nodes-trigger')
    expect(trigger.textContent).toContain('2 nodes')
    // Collapsed by default: Radix unmounts the content, so no rows yet.
    expect(screen.queryByTestId('analytics-node-row')).toBeNull()

    await act(async () => {
      trigger.click()
    })

    await waitFor(() => expect(screen.getAllByTestId('analytics-node-row')).toHaveLength(2))
    const ids = screen
      .getAllByTestId('analytics-node-row')
      .map((el) => el.getAttribute('data-node-id'))
    expect(ids).toEqual(['1', '2'])
  })

  it('omits the nodes section when an operator has no node boxes', async () => {
    listOperatorContractRecords.mockResolvedValue([
      { id: 7n, record: makeOperatorContractRecord() },
    ])
    listNodeContractRecords.mockResolvedValue([])
    useOperatorNfd.mockReturnValue({ data: undefined })

    await mount()

    await screen.findByTestId('analytics-operator-card')
    expect(screen.queryByTestId('analytics-nodes-trigger')).toBeNull()
  })

  // The node box carries the same 30-slot ring as its operator. Showing only
  // the 24h figure made a node whose last settle was yesterday read $0.00 with
  // nothing to explain it — the wider windows are what make it legible.
  it('shows every revenue window per node, not just the current UTC bucket', async () => {
    const day = currentDayIndex()
    const buckets = Array.from({ length: 30 }, () => 0n)
    buckets[(day - 1) % 30] = 4_000_000n
    buckets[(day - 9) % 30] = 1_000_000n

    listOperatorContractRecords.mockResolvedValue([
      { id: 1n, record: makeOperatorContractRecord({ liveNodeCount: 1n }) },
    ])
    listNodeContractRecords.mockResolvedValue([
      {
        operatorId: 1n,
        nodeId: 1n,
        record: makeNodeContractRecord({
          totalRevenueGross: 5_000_000n,
          bucketsLastDay: BigInt(day - 1),
          revenueBuckets: buckets as unknown as NodeContractEntry['record']['revenueBuckets'],
        }),
      },
    ])
    useOperatorNfd.mockReturnValue({ data: undefined })

    await mount()
    await openNodes()

    const revenue = await screen.findByTestId('analytics-node-revenue')
    const text = revenue.textContent ?? ''
    expect(text).toContain('Rev · 24h')
    expect(text).toContain('today (UTC)')
    expect(text).toContain('Rev · 7d')
    expect(text).toContain('$4.00')
    expect(text).toContain('Rev · 30d')
    expect(text).toContain('$5.00')
  })

  it('renders produced-image volume on the node row', async () => {
    listOperatorContractRecords.mockResolvedValue([
      { id: 1n, record: makeOperatorContractRecord({ liveNodeCount: 1n }) },
    ])
    listNodeContractRecords.mockResolvedValue([
      {
        operatorId: 1n,
        nodeId: 1n,
        // outputUnits = [None, Tokens, Images, …]
        record: makeNodeContractRecord({ outputUnits: [0n, 900n, 18n, 0n, 0n, 0n, 0n, 0n] }),
      },
    ])
    useOperatorNfd.mockReturnValue({ data: undefined })

    await mount()
    await openNodes()

    const row = await screen.findByTestId('analytics-node-row')
    expect(row.textContent).toContain('Images')
    expect(row.textContent).toContain('18')
  })

  // The outcomes strip is conditional so a clean node keeps the modal short.
  it('hides the outcomes strip for a clean node and shows it once a ticket goes sideways', async () => {
    listOperatorContractRecords.mockResolvedValue([
      { id: 1n, record: makeOperatorContractRecord({ liveNodeCount: 2n }) },
    ])
    listNodeContractRecords.mockResolvedValue([
      { operatorId: 1n, nodeId: 1n, record: makeNodeContractRecord({ ticketsSettled: 5n }) },
      {
        operatorId: 1n,
        nodeId: 2n,
        record: makeNodeContractRecord({
          ticketsSettled: 5n,
          ticketsFrozenDispute: 1n,
          totalFrozenDisputeUsdc: 250_000n,
        }),
      },
    ])
    useOperatorNfd.mockReturnValue({ data: undefined })

    await mount()
    await openNodes()

    await waitFor(() => expect(screen.getAllByTestId('analytics-node-row')).toHaveLength(2))
    const outcomes = screen.getAllByTestId('analytics-node-outcomes')
    expect(outcomes).toHaveLength(1)
    expect(outcomes[0].textContent).toContain('Frozen')
    expect(outcomes[0].textContent).toContain('$0.25')
  })
})

describe('AnalyticsPage image volume', () => {
  it('surfaces produced images on the operator card and the protocol hero', async () => {
    listOperatorContractRecords.mockResolvedValue([
      {
        id: 1n,
        record: makeOperatorContractRecord({
          totalInputTokens: 1_000n,
          outputUnits: [0n, 800n, 18n, 0n, 0n, 0n, 0n, 0n],
        }),
      },
    ])
    useOperatorNfd.mockReturnValue({ data: undefined })

    await mount()

    expect((await screen.findByTestId('analytics-operator-images')).textContent).toContain(
      '18 images',
    )
    expect((await screen.findByTestId('analytics-protocol-images')).textContent).toContain('18')
  })

  it('omits the image chips entirely for a text-only network', async () => {
    listOperatorContractRecords.mockResolvedValue([
      {
        id: 1n,
        record: makeOperatorContractRecord({
          outputUnits: [0n, 800n, 0n, 0n, 0n, 0n, 0n, 0n],
        }),
      },
    ])
    useOperatorNfd.mockReturnValue({ data: undefined })

    await mount()

    await screen.findByTestId('analytics-operator-card')
    expect(screen.queryByTestId('analytics-operator-images')).toBeNull()
    expect(screen.queryByTestId('analytics-protocol-images')).toBeNull()
  })
})

// tokensPerSecEwma is an instantaneous decode RATE smoothed over a record's
// last ~10 token settles. The hero used to SUM it across operator boxes and
// label the result aggregate network throughput, which is not a quantity: it
// rose when an operator merely registered, and one mis-measured node set the
// figure for the whole network (mainnet read 3,205 tok/s off three operators
// whose upstreams top out in the low hundreds).
describe('AnalyticsPage throughput', () => {
  it('reports the median node decode rate, not the sum across nodes', async () => {
    listOperatorContractRecords.mockResolvedValue([
      { id: 1n, record: makeOperatorContractRecord({ liveNodeCount: 3n }) },
    ])
    // Median 120; the sum would be 2,240 and the mean 746.
    listNodeContractRecords.mockResolvedValue([
      { operatorId: 1n, nodeId: 1n, record: makeNodeContractRecord({ tokensPerSecEwma: 20n }) },
      { operatorId: 1n, nodeId: 2n, record: makeNodeContractRecord({ tokensPerSecEwma: 120n }) },
      { operatorId: 1n, nodeId: 3n, record: makeNodeContractRecord({ tokensPerSecEwma: 2_100n }) },
    ])
    useOperatorNfd.mockReturnValue({ data: undefined })

    await mount()

    const tile = await screen.findByTestId('analytics-protocol-throughput')
    expect(tile.textContent).toContain('120 tok/s')
    expect(tile.textContent).not.toContain('2,240')
  })

  // A node that has never settled a token request has no rate — which is not
  // the same as a rate of zero, and must not drag the median toward one.
  it('ignores nodes with no recorded rate', async () => {
    listOperatorContractRecords.mockResolvedValue([
      { id: 1n, record: makeOperatorContractRecord({ liveNodeCount: 3n }) },
    ])
    listNodeContractRecords.mockResolvedValue([
      { operatorId: 1n, nodeId: 1n, record: makeNodeContractRecord({ tokensPerSecEwma: 0n }) },
      { operatorId: 1n, nodeId: 2n, record: makeNodeContractRecord({ tokensPerSecEwma: 0n }) },
      { operatorId: 1n, nodeId: 3n, record: makeNodeContractRecord({ tokensPerSecEwma: 90n }) },
    ])
    useOperatorNfd.mockReturnValue({ data: undefined })

    await mount()

    expect((await screen.findByTestId('analytics-protocol-throughput')).textContent).toContain(
      '90 tok/s',
    )
  })

  // The operator box carries its OWN EWMA, folded over every settle across all
  // of that operator's nodes — so a nonzero one here is exactly what the old
  // sum read. The fixture is the real mainnet figure, so this fails the moment
  // anyone reaches back to the operator boxes for this tile.
  it('shows an em-dash rather than falling back to the operator EWMA', async () => {
    listOperatorContractRecords.mockResolvedValue([
      {
        id: 1n,
        record: makeOperatorContractRecord({ liveNodeCount: 1n, tokensPerSecEwma: 3_205n }),
      },
    ])
    listNodeContractRecords.mockResolvedValue([
      { operatorId: 1n, nodeId: 1n, record: makeNodeContractRecord({ tokensPerSecEwma: 0n }) },
    ])
    useOperatorNfd.mockReturnValue({ data: undefined })

    await mount()

    const tile = await screen.findByTestId('analytics-protocol-throughput')
    expect(tile.textContent).toContain('—')
    expect(tile.textContent).not.toContain('3,205')
  })

  // A node the contract marked inactive, or one flagged staging, keeps its last
  // recorded rate in the box forever. Neither is routable, so neither may set a
  // figure the page presents as the network's.
  it('excludes inactive and staging nodes from the median', async () => {
    listOperatorContractRecords.mockResolvedValue([
      { id: 1n, record: makeOperatorContractRecord({ liveNodeCount: 3n }) },
    ])
    listNodeContractRecords.mockResolvedValue([
      {
        operatorId: 1n,
        nodeId: 1n,
        record: makeNodeContractRecord({ tokensPerSecEwma: 70n }),
      },
      {
        operatorId: 1n,
        nodeId: 2n,
        record: makeNodeContractRecord({ tokensPerSecEwma: 2_100n, status: 2 }),
      },
      {
        operatorId: 1n,
        nodeId: 3n,
        record: makeNodeContractRecord({ tokensPerSecEwma: 2_200n, staging: 1 }),
      },
    ])
    useOperatorNfd.mockReturnValue({ data: undefined })

    await mount()

    // Only the active production node counts: 70, not the 2,100/2,200 median
    // an unfiltered walk would produce.
    expect((await screen.findByTestId('analytics-protocol-throughput')).textContent).toContain(
      '70 tok/s',
    )
  })

  // The hero strip and the Network-reach tile render the same value from the
  // same field. Asserting only the hero would miss a change that rewired one.
  it('shows the same figure on the network-reach tile', async () => {
    listOperatorContractRecords.mockResolvedValue([
      { id: 1n, record: makeOperatorContractRecord({ liveNodeCount: 1n }) },
    ])
    listNodeContractRecords.mockResolvedValue([
      { operatorId: 1n, nodeId: 1n, record: makeNodeContractRecord({ tokensPerSecEwma: 137n }) },
    ])
    useOperatorNfd.mockReturnValue({ data: undefined })

    await mount()

    await screen.findByTestId('analytics-protocol-throughput')
    expect(screen.getAllByText('137 tok/s').length).toBeGreaterThanOrEqual(2)
    expect(screen.getByText('median node decode')).toBeTruthy()
  })
})

// Minimal CatalogRow for the model surface — the page only reads
// operator.{id,nodeId}, models, modelInfos, and reachability. The rest of the
// RoutableNode / CatalogRow shape is cast (the component never touches it).
function makeCatalogRow(
  operatorId: bigint,
  nodeId: bigint,
  models: Array<[string, Partial<ModelInfo>]>,
): CatalogRow {
  const modelInfos = new Map<string, ModelInfo>(
    models.map(([id, info]) => [
      id,
      { inputModalities: ['text'], outputModalities: ['text'], ...info } as ModelInfo,
    ]),
  )
  return {
    operator: { id: operatorId, nodeId },
    models: models.map(([id]) => id),
    modelInfos,
    reachability: 'ok',
  } as unknown as CatalogRow
}

describe('AnalyticsPage model surface', () => {
  it('shows the operator model summary and per-node model rows with rate + context', async () => {
    listOperatorContractRecords.mockResolvedValue([
      { id: 1n, record: makeOperatorContractRecord({ liveNodeCount: 1n }) },
    ])
    listNodeContractRecords.mockResolvedValue([
      { operatorId: 1n, nodeId: 1n, record: makeNodeContractRecord() },
    ])
    useOperatorNfd.mockReturnValue({ data: undefined })
    useOperatorCatalog.mockReturnValue({
      rows: [
        makeCatalogRow(1n, 1n, [
          ['llama-3.3-70b', { inputUsdPer1m: 0.55, outputUsdPer1m: 5.5, contextWindow: 128000 }],
        ]),
      ],
    })

    await mount()

    // Operator-level summary chip.
    const summary = await screen.findByTestId('analytics-operator-models')
    expect(summary.textContent).toContain('llama-3.3-70b')
    // The model id is led by its family brand mark, resolved from the raw id
    // (llama → meta) by the shared model-family-icon resolver — same one the
    // in-app picker uses.
    const summaryGlyph = summary.querySelector('[data-testid="model-family-glyph"]')
    expect(summaryGlyph?.getAttribute('data-family')).toBe('meta')

    // Expand the node breakdown to reveal the per-node model line.
    const trigger = await screen.findByTestId('analytics-nodes-trigger')
    await act(async () => {
      trigger.click()
    })

    const modelLine = await screen.findByTestId('analytics-node-model')
    expect(modelLine.textContent).toContain('llama-3.3-70b')
    // Per-node row also leads with the family glyph.
    expect(
      modelLine.querySelector('[data-testid="model-family-glyph"]')?.getAttribute('data-family'),
    ).toBe('meta')
    // Rate and context render in aligned sibling columns now, with the `/1M`
    // and `ctx` units hoisted into the column headers — so they live in the
    // surrounding models block, not inside the model-name cell.
    const modelsBlock = await screen.findByTestId('analytics-node-models')
    expect(modelsBlock.textContent).toContain('$0.55 · $5.50')
    expect(modelsBlock.textContent).toContain('128,000')
  })

  // An image-only model has no per-1M token rate at all, so the token-rate cell
  // alone rendered it as a bare em-dash — as if the operator advertised nothing.
  it('prices an image-only model per image instead of showing an em-dash', async () => {
    listOperatorContractRecords.mockResolvedValue([
      { id: 1n, record: makeOperatorContractRecord({ liveNodeCount: 1n }) },
    ])
    listNodeContractRecords.mockResolvedValue([
      { operatorId: 1n, nodeId: 1n, record: makeNodeContractRecord() },
    ])
    useOperatorNfd.mockReturnValue({ data: undefined })
    useOperatorCatalog.mockReturnValue({
      rows: [
        makeCatalogRow(1n, 1n, [
          [
            'grok-imagine-image',
            {
              outputModalities: ['image'],
              servesImageGen: true,
              // 1024²-standard base, with a higher worst-case ceiling → a range.
              imageDefaultMicroUsdc: 40_000,
              imageRateMicroUsdc: 40_000,
              imageCapMicroUsdc: 160_000,
            },
          ],
        ]),
      ],
    })

    await mount()
    await openNodes()

    const rate = await screen.findByTestId('analytics-model-image-rate')
    expect(rate.textContent).toContain('$0.04')
    expect(rate.textContent).toContain('$0.16')
    expect(rate.textContent).toContain('/img')
    // The token-rate line is absent for an image-only model, so the rate cell
    // holds the per-image price alone — and must not also fall back to the
    // em-dash it used to show. (The context column still reads '—' here: this
    // fixture advertises no context window, which is a separate, honest gap.)
    expect(rate.parentElement?.textContent).not.toContain('—')
  })

  it('shows an honest unreachable note when a node could not be probed', async () => {
    listOperatorContractRecords.mockResolvedValue([
      { id: 1n, record: makeOperatorContractRecord({ liveNodeCount: 1n }) },
    ])
    listNodeContractRecords.mockResolvedValue([
      { operatorId: 1n, nodeId: 1n, record: makeNodeContractRecord() },
    ])
    useOperatorNfd.mockReturnValue({ data: undefined })
    useOperatorCatalog.mockReturnValue({
      rows: [
        {
          operator: { id: 1n, nodeId: 1n },
          models: [],
          modelInfos: new Map(),
          reachability: 'failing',
        } as unknown as CatalogRow,
      ],
    })

    await mount()

    const trigger = await screen.findByTestId('analytics-nodes-trigger')
    await act(async () => {
      trigger.click()
    })

    const modelsBlock = await screen.findByTestId('analytics-node-models')
    expect(modelsBlock.textContent).toContain('node unreachable')
    expect(screen.queryByTestId('analytics-node-model')).toBeNull()
  })

  // Discovery never tries a staging node the user hasn't allowed, so its row
  // stays at `probing` and the note would promise models that never come.
  it('says a held-out staging node isn’t checked, until staging nodes are allowed', async () => {
    listOperatorContractRecords.mockResolvedValue([
      { id: 1n, record: makeOperatorContractRecord({ liveNodeCount: 1n }) },
    ])
    listNodeContractRecords.mockResolvedValue([
      { operatorId: 1n, nodeId: 1n, record: makeNodeContractRecord() },
    ])
    useOperatorNfd.mockReturnValue({ data: undefined })
    useOperatorCatalog.mockReturnValue({
      rows: [
        {
          operator: { id: 1n, nodeId: 1n, staging: 1 },
          models: [],
          modelInfos: new Map(),
          reachability: 'probing',
        } as unknown as CatalogRow,
      ],
    })

    await mount()
    await openNodes()

    const modelsBlock = await screen.findByTestId('analytics-node-models')
    expect(modelsBlock.textContent).toContain('Staging node')
    act(() => setAllowStaging(true))
    expect(screen.getByTestId('analytics-node-models').textContent).toContain('Probing models')
  })
})

describe('AnalyticsPage operators filter + sort', () => {
  // Three operators with deliberately diverging stats so each control's effect
  // is unambiguous: #1 active/most-nodes, #2 evicted/most-tokens+gross,
  // #3 active/fewest-of-everything.
  function seedOperators() {
    listOperatorContractRecords.mockResolvedValue([
      {
        id: 1n,
        record: makeOperatorContractRecord({
          status: 1,
          liveNodeCount: 9n,
          totalInputTokens: 10n,
          outputUnits: [0n, 10n, 0n, 0n, 0n, 0n, 0n, 0n],
          totalRevenueGross: 100n,
        }),
      },
      {
        id: 2n,
        record: makeOperatorContractRecord({
          status: 0,
          liveNodeCount: 1n,
          totalInputTokens: 500n,
          outputUnits: [0n, 500n, 0n, 0n, 0n, 0n, 0n, 0n],
          totalRevenueGross: 9_999n,
        }),
      },
      {
        id: 3n,
        record: makeOperatorContractRecord({
          status: 1,
          liveNodeCount: 2n,
          totalInputTokens: 1n,
          outputUnits: [0n, 1n, 0n, 0n, 0n, 0n, 0n, 0n],
          totalRevenueGross: 5n,
        }),
      },
    ])
    useOperatorNfd.mockReturnValue({ data: undefined })
  }

  function renderedOperatorIds(): string[] {
    return screen
      .getAllByTestId('analytics-operator-card')
      .map((el) => el.getAttribute('data-operator-id') ?? '')
  }

  it('defaults to every operator in chain (id-ascending) order', async () => {
    seedOperators()
    await mount()

    await waitFor(() => expect(screen.getAllByTestId('analytics-operator-card')).toHaveLength(3))
    expect(renderedOperatorIds()).toEqual(['1', '2', '3'])
    // No count note while the full set is shown.
    expect(screen.queryByTestId('analytics-operator-count')).toBeNull()
  })

  it('filters to active operators only', async () => {
    seedOperators()
    await mount()
    await screen.findByTestId('analytics-status-filter')

    await act(async () => {
      screen.getByRole('radio', { name: 'Active' }).click()
    })

    await waitFor(() => expect(renderedOperatorIds()).toEqual(['1', '3']))
    // The evicted operator (#2) is gone, and the "showing N of M" note appears.
    expect(screen.getByTestId('analytics-operator-count').textContent).toBe('2 of 3')
  })

  it('filters to evicted operators only', async () => {
    seedOperators()
    await mount()
    await screen.findByTestId('analytics-status-filter')

    await act(async () => {
      screen.getByRole('radio', { name: 'Evicted' }).click()
    })

    await waitFor(() => expect(renderedOperatorIds()).toEqual(['2']))
    expect(screen.getByTestId('analytics-operator-count').textContent).toBe('1 of 3')
  })

  it('shows an empty note when the active filter hides every operator', async () => {
    listOperatorContractRecords.mockResolvedValue([
      { id: 1n, record: makeOperatorContractRecord({ status: 0 }) },
    ])
    useOperatorNfd.mockReturnValue({ data: undefined })
    await mount()
    await screen.findByTestId('analytics-status-filter')

    await act(async () => {
      screen.getByRole('radio', { name: 'Active' }).click()
    })

    await waitFor(() =>
      expect(screen.getByTestId('analytics-operators-filtered-empty')).toBeTruthy(),
    )
    expect(screen.queryByTestId('analytics-operator-card')).toBeNull()
  })

  // Drive the Radix sort Select: click the trigger to open the listbox, then
  // pick an option. Relies on the hasPointerCapture/scrollIntoView shims in
  // src/test/setup-env.ts.
  async function chooseSort(optionName: string) {
    await act(async () => {
      screen.getByTestId('analytics-sort-select').click()
    })
    const option = await screen.findByRole('option', { name: optionName })
    await act(async () => {
      option.click()
    })
  }

  it('sorts by tokens served, descending', async () => {
    seedOperators()
    await mount()
    await screen.findByTestId('analytics-sort-select')

    await chooseSort('Tokens served')

    // #2 (1000 tok) > #1 (20 tok) > #3 (2 tok).
    await waitFor(() => expect(renderedOperatorIds()).toEqual(['2', '1', '3']))
  })

  it('sorts by live nodes, descending', async () => {
    seedOperators()
    await mount()
    await screen.findByTestId('analytics-sort-select')

    await chooseSort('Live nodes')

    // #1 (9) > #3 (2) > #2 (1).
    await waitFor(() => expect(renderedOperatorIds()).toEqual(['1', '3', '2']))
  })

  it('sorts by lifetime gross, descending', async () => {
    seedOperators()
    await mount()
    await screen.findByTestId('analytics-sort-select')

    await chooseSort('Lifetime gross')

    // #2 (9999) > #1 (100) > #3 (5).
    await waitFor(() => expect(renderedOperatorIds()).toEqual(['2', '1', '3']))
  })

  it('keeps filter and sort composable', async () => {
    seedOperators()
    await mount()
    await screen.findByTestId('analytics-status-filter')

    await act(async () => {
      screen.getByRole('radio', { name: 'Active' }).click()
    })
    await chooseSort('Live nodes')

    // Active set is {#1, #3}; by live nodes that's #1 (9) then #3 (2).
    await waitFor(() => expect(renderedOperatorIds()).toEqual(['1', '3']))
    expect(screen.getByTestId('analytics-operator-count').textContent).toBe('2 of 3')
  })
})
