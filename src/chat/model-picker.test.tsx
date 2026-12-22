/* @vitest-environment jsdom */
import * as React from 'react'
import { useEffect, useState } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { TooltipProvider } from '@/components/ui/tooltip'
import {
  Outlet,
  RouterProvider,
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
} from '@tanstack/react-router'
import type { ModelCapacity, Operator, TEEStatus } from '@txnlab/zerosignal'
import { PROTO_VERSION } from '@txnlab/zs-proto/wire'

import { ModelPicker, openScrollTopFor } from './model-picker'
import { FAVORITES_STORAGE_KEY } from './model-picker-favorites'
import { FOCUS_COMPOSER_EVENT } from './composer-focus-signal'
import { TOGGLE_MODEL_PICKER_EVENT } from './model-picker-signal'
import { setMatchMediaCoarsePointer, setMatchMediaMobile } from '../test/use-mobile'
import { abbreviateAddress } from '../lib/address'
import type { RoutableNode } from '../algorand/operators'
import type { ZsBuiltinToolEntry, ModelReasoning } from '../stream/operator-details'
import { setWebSearchEnabled } from '../stream/web-search-toggle'
import { setRequireTee } from '../operators/routing-prefs'
import { retentionCopy } from '../operators/retention'
import { __resetTeeAttestationForTests } from '../operators/tee-attestation'
import {
  fakeOperator,
  fakeTeeStatus,
  seedDiscovery,
  type FakeDiscovery,
} from '../test/fake-discovery'

vi.mock('../stream/operator-details.ts', async () => {
  const actual = await vi.importActual<typeof import('../stream/operator-details.ts')>(
    '../stream/operator-details.ts',
  )
  // The §5b drill-in (useDeepWeightsDigest, model-detail.tsx) is the one details
  // GET the picker still makes itself. Defaulted to null (no deep enrichment) so
  // tests that don't care about it never see an unmocked-network throw; the
  // weights-trust tests below override it.
  return { ...actual, fetchModelDeepDetails: vi.fn().mockResolvedValue(null) }
})

vi.mock('../auth/session-provider.tsx', () => ({
  useSession: () => fakeSession,
}))

// Operator NFD resolution — decorative only (the detail card's operator label
// and its avatar). Defaulted to "no registry", so every test that doesn't care
// keeps rendering the abbreviated owner address and never touches algod; the
// NFD test below installs a resolver of its own.
vi.mock('../algorand/nfd-resolver.ts', async () => {
  const actual = await vi.importActual<typeof import('../algorand/nfd-resolver.ts')>(
    '../algorand/nfd-resolver.ts',
  )
  return {
    ...actual,
    getNfdResolver: vi.fn(() => null),
    // Pinned so the label's href doesn't depend on which network the test
    // environment happens to resolve to; the real per-network host mapping is
    // covered by nfd-resolver.test.ts.
    getNfdProfileUrl: (name: string) => `https://nfd.example/name/${name}`,
  }
})

// The picker's rate line resolves additive-fee context via these hooks
// to gross operator-advertised rates up to payer-net. Stubbed to the
// "no context yet" shape by default so existing rate assertions keep
// reading operator-net rates with no tooltip; the dedicated payer-net
// describe overrides these to exercise the live-fee path.
let fakeProtocolFeeBps: number | null = null
vi.mock('../algorand/use-settlement-fee.ts', () => ({
  useProtocolFeeBps: () => ({ feeBps: fakeProtocolFeeBps }),
}))

// Spendable-balance mock for affordability (model-affordability.ts). Default
// null (balance unknown) → every model reads as affordable, so existing tests
// are unaffected; the affordability describe overrides it to exercise the
// disabled-unaffordable path.
let fakeUsdcBaseUnits: bigint | null = null
vi.mock('../funding/use-account-balance.ts', () => ({
  useAccountBalance: () => ({ usdcBaseUnits: fakeUsdcBaseUnits }),
}))

// Reset the additive-fee mocks between tests so a describe that opts
// into the payer-net path doesn't leak its overrides into the rest of
// the suite. Also resets the §5b drill-in fetch to its harmless "no deep
// enrichment" default for every test regardless of which nested describe it
// lives in — an unmocked/undefined-returning mock would surface as a
// TanStack Query "data cannot be undefined" error the moment any test opens
// a flyout/drawer, so this reset can't be scoped to only the tests that care.
beforeEach(() => {
  fakeProtocolFeeBps = null
  fakeUsdcBaseUnits = null
  fetchModelDeepDetails.mockReset().mockResolvedValue(null)
  getNfdResolver.mockReset().mockReturnValue(null)
  // The display grace is module state, persisted: a node attested in one test
  // would otherwise keep its badged row in the next.
  __resetTeeAttestationForTests()
  // Installed before any render, so the picker's first subscribe finds this
  // and never starts the real registry.
  fleet = seedDiscovery()
})

const { fetchModelDeepDetails } = (await import('../stream/operator-details.ts')) as unknown as {
  fetchModelDeepDetails: Mock
}
const { getNfdResolver } = (await import('../algorand/nfd-resolver.ts')) as unknown as {
  getNfdResolver: Mock
}

interface FakeSession {
  warmRecord: {
    selectedOperatorId: bigint | null
    selectedModelId: string | null
    autoMode?: boolean
    selectedRequireTee?: boolean
  } | null
  setSelectedModel: Mock
}
let fakeSession: FakeSession

function makeOperator(id: bigint, baseUrl: string): RoutableNode {
  return {
    id,
    nodeId: 0n,
    ownerAddr: 'A'.padEnd(58, 'A'),
    signingAddr: 'B'.padEnd(58, 'B'),
    signingPubKey: new Uint8Array(32),
    nfdAppId: 0n,
    baseUrl,
  }
}

/** One model as a fixture spells it: the client's ModelInfo field names. */
type ModelFixture = Record<string, unknown>

/** What a node answers its details probe with, plus the registry's verdict on
 *  its TEE evidence when it advertises one. */
interface NodeDetails {
  models: Map<string, ModelFixture>
  builtinTools: ZsBuiltinToolEntry[]
  protoVersion: string
  tee?: TEEStatus
}

function aggregate(
  entries: Array<[string, ModelFixture]>,
  builtinTools: ZsBuiltinToolEntry[] = [],
): NodeDetails {
  return { builtinTools, models: new Map(entries), protoVersion: PROTO_VERSION }
}

// The fleet a test declares before it renders: the nodes the chain lists, and
// what each one's details probe answers. Wrapper publishes them through `fleet`
// (see `publishFleet`), so holding an answer back leaves that node mid-probe.
const chainNodes = vi.fn<() => Promise<RoutableNode[]>>()
const nodeDetails = vi.fn<(baseUrl: string) => Promise<NodeDetails>>()
let fleet: FakeDiscovery

/** ModelInfo fields the SDK's ModelCapacity carries under the same name. */
const SAME_NAME_FIELDS = new Set([
  'inputModalities',
  'outputModalities',
  'inputUsdPer1m',
  'outputUsdPer1m',
  'contextWindow',
  'maxOutputTokens',
  'imageRateMicroUsdc',
  'imageEditRateMicroUsdc',
  'imageToolRateMicroUsdc',
  'imageEditToolRateMicroUsdc',
  'imageToolBaseMicroUsdc',
  'imageEditToolBaseMicroUsdc',
  'toolUse',
  'tags',
  'weightsDigest',
  'weightsUnverifiable',
  'source',
  'retention',
])

/**
 * One fixture model as the registry holds it. A field with no SDK equivalent
 * throws, so a fixture cannot set something the picker would never see — a
 * `description`, for one, which no node's details advertise.
 */
function capacityOf(modelId: string, info: ModelFixture): Partial<ModelCapacity> {
  // Fixtures name modalities only where a model differs from plain text.
  const cap: Partial<ModelCapacity> = { inputModalities: ['text'], outputModalities: ['text'] }
  for (const [field, value] of Object.entries(info)) {
    if (value === undefined) continue
    if (SAME_NAME_FIELDS.has(field)) {
      Object.assign(cap, { [field]: value })
    } else if (field === 'servesImageGen') {
      cap.advertisesImageGen = value as boolean
    } else if (field === 'servesImageEdit') {
      cap.advertisesImageEdit = value as boolean
    } else if (field === 'reasoning') {
      const r = value as ModelReasoning
      cap.reasoning = {
        supported: r.supported,
        ...(r.allowedEfforts && { allowed_efforts: r.allowedEfforts }),
        ...(r.defaultEffort && { default_effort: r.defaultEffort }),
      }
    } else {
      throw new Error(`fixture field ${field} on ${modelId} has no ModelCapacity equivalent`)
    }
  }
  return cap
}

/** The node as the registry publishes it: probing until `details` lands. */
function operatorFor(node: RoutableNode, details: NodeDetails | undefined): Operator {
  const chain = {
    id: Number(node.id),
    nodeId: Number(node.nodeId),
    nfdAppId: Number(node.nfdAppId),
    ownerAddr: node.ownerAddr,
    signingAddr: node.signingAddr,
    ticketSigningKey: node.signingPubKey,
    baseUrl: node.baseUrl,
  }
  if (details === undefined) {
    return fakeOperator({
      ...chain,
      probed: false,
      reachable: false,
      lastRefreshAt: undefined,
      reachableAsOf: undefined,
      ephemeralRecipient: undefined,
      ephemeralExpiry: 0,
      ephemeralIssuedAt: 0,
    })
  }
  const serves: Record<string, Partial<ModelCapacity>> = {}
  let minChargeMicroUsdc = 0
  for (const [modelId, { minChargeMicroUsdc: floor, ...info }] of details.models) {
    // A node-wide floor, which ModelInfo repeats on every model.
    if (typeof floor === 'number') minChargeMicroUsdc = floor
    serves[modelId] = capacityOf(modelId, info)
  }
  return fakeOperator({
    ...chain,
    serves,
    builtinTools: details.builtinTools,
    protoVersion: details.protoVersion,
    minChargeMicroUsdc,
    ...(details.tee && { tee: details.tee }),
  })
}

/**
 * Publishes the declared fleet as discovery would see it come in: every node
 * probing once the chain read lands (which settles boot), then each node
 * republished as its answer arrives.
 */
async function publishFleet(discovery: FakeDiscovery): Promise<void> {
  const nodes = await chainNodes()
  const answers = new Map<RoutableNode, NodeDetails>()
  const publish = () => discovery.publish(nodes.map((n) => operatorFor(n, answers.get(n))))
  publish()
  discovery.settle()
  await Promise.all(
    nodes.map(async (n) => {
      answers.set(n, await nodeDetails(n.baseUrl))
      publish()
    }),
  )
}

function Wrapper({ children }: { children: React.ReactNode }) {
  const [client] = useState(
    () =>
      new QueryClient({
        defaultOptions: { queries: { retry: false, staleTime: Infinity } },
      }),
  )
  // On mount rather than in each test, so the fleet a test declared before it
  // rendered is what the picker sees, and a remount re-reads the same one.
  useEffect(() => {
    void publishFleet(fleet)
  }, [])
  // The picker footer's `<Link to="/dev/analytics">` requires Router
  // context. A minimal in-memory router with the children rendered on
  // an index route satisfies useRouter() without coupling the test to
  // the real route tree.
  const [router] = useState(() => {
    const rootRoute = createRootRoute({ component: Outlet })
    const indexRoute = createRoute({
      getParentRoute: () => rootRoute,
      path: '/',
      component: () => <>{children}</>,
    })
    return createRouter({
      routeTree: rootRoute.addChildren([indexRoute]),
      history: createMemoryHistory({ initialEntries: ['/'] }),
      defaultPreload: false,
    })
  })
  return (
    <QueryClientProvider client={client}>
      <TooltipProvider>
        <RouterProvider router={router} />
      </TooltipProvider>
    </QueryClientProvider>
  )
}

async function openDialog() {
  const toggle = await screen.findByTestId('model-picker-toggle')
  await act(async () => {
    fireEvent.pointerDown(toggle, { button: 0 })
    fireEvent.click(toggle)
  })
  return await screen.findByTestId('model-picker-dialog')
}

/** Locate a picker row by its model id. Row order is not alphabetical (chat
 *  models sort ahead of image-only ones), so index-based selection is brittle. */
async function rowFor(scope: HTMLElement, modelId: string): Promise<HTMLElement> {
  const rows = await within(scope).findAllByTestId('model-picker-row')
  const hit = rows.find((r) => r.textContent?.includes(modelId))
  if (!hit) throw new Error(`no picker row for ${modelId}`)
  return hit
}

/** The model a detail card describes. Read off the accessible name of the card's
 *  favorite toggle, which the header names after the model the card is for. */
function detailModelId(scope: HTMLElement): string {
  const toggle = within(scope).getByTestId('model-picker-row-favorite-toggle')
  return (toggle.getAttribute('aria-label') ?? '').replace(/^(Unfavorite|Favorite) /, '')
}

/** Arm the flyout's movement gate: the first move records the origin,
 *  the second crosses the ≥6px distance threshold (and, bubbling from
 *  the row, doubles as the row's hover-intent trigger). */
function armFlyoutHover(el: HTMLElement) {
  fireEvent.mouseMove(el, { clientX: 10, clientY: 10 })
  fireEvent.mouseMove(el, { clientX: 30, clientY: 10 })
}

/** Step the model-detail operator pager (wrapping) until the viewed operator
 *  matches `operatorId`, then return the pager's center node. Throws after a
 *  full cycle so a wrong id fails loudly instead of looping forever. */
function pageFlyoutTo(scope: HTMLElement, operatorId: string): HTMLElement {
  const next = within(scope).getByTestId('model-picker-detail-operator-next')
  for (let i = 0; i < 8; i++) {
    const center = within(scope).getByTestId('model-picker-detail-operator')
    if (center.dataset.operatorId === operatorId) return center
    fireEvent.click(next)
  }
  throw new Error(`operator ${operatorId} never surfaced in the pager`)
}

/** Geometry the on-open reveal tests pretend the list has (jsdom has no layout
 *  engine — see `stubPickerLayout`). A 400px viewport of 44px rows. */
const REVEAL_ROW_H = 44
const REVEAL_VIEWPORT = 400
const REVEAL_MODEL_COUNT = 40
/** Row 30 of 40 centered in a 400px viewport: 30×44 − (400−44)/2 = 1142. */
const REVEAL_EXPECTED_TOP = 1142

/** 40 models, ascending price, so the catalog's price-first order matches the id
 *  suffix and a row's index is predictable. */
function manyModels(): NodeDetails {
  return aggregate(
    Array.from({ length: REVEAL_MODEL_COUNT }, (_, i): [string, Record<string, unknown>] => [
      `m-${String(i).padStart(2, '0')}`,
      { inputUsdPer1m: i + 1, outputUsdPer1m: i + 2 },
    ]),
  )
}

/** jsdom reports every layout metric as 0, which makes the on-open reveal inert
 *  (`openScrollTopFor` bails on `clientHeight <= 0` — which is exactly why the
 *  rest of this suite is unaffected by the feature). Fake a 400px list of 44px
 *  rows, deriving each row's `offsetTop` from its position in DOM order so the
 *  stub survives re-renders, filter changes, and rows arriving in waves.
 *  Everything else keeps jsdom's 0 default. Returns a restore fn. */
function stubPickerLayout(): () => void {
  const saved = (
    [
      ['clientHeight', Element.prototype],
      ['scrollHeight', Element.prototype],
      ['offsetTop', HTMLElement.prototype],
      ['offsetHeight', HTMLElement.prototype],
    ] as const
  ).map(([k, proto]) => [k, proto, Object.getOwnPropertyDescriptor(proto, k)!] as const)

  const isList = (n: Element) => n.getAttribute('data-testid') === 'model-picker-list'
  const rowsIn = (list: Element) =>
    Array.from(list.querySelectorAll('[data-testid="model-picker-row"]'))

  Object.defineProperty(Element.prototype, 'clientHeight', {
    configurable: true,
    get(this: Element) {
      return isList(this) ? REVEAL_VIEWPORT : 0
    },
  })
  Object.defineProperty(Element.prototype, 'scrollHeight', {
    configurable: true,
    get(this: Element) {
      return isList(this) ? rowsIn(this).length * REVEAL_ROW_H : 0
    },
  })
  Object.defineProperty(HTMLElement.prototype, 'offsetHeight', {
    configurable: true,
    get() {
      return REVEAL_ROW_H
    },
  })
  Object.defineProperty(HTMLElement.prototype, 'offsetTop', {
    configurable: true,
    get(this: HTMLElement) {
      const list = this.closest('[data-testid="model-picker-list"]')
      if (!list) return 0
      // The dialog body refs a wrapper div around each row; the drawer refs the
      // row itself. Normalise to the row node, then index it in DOM order.
      const row = this.matches('[data-testid="model-picker-row"]')
        ? this
        : this.querySelector('[data-testid="model-picker-row"]')
      const i = row ? rowsIn(list).indexOf(row) : -1
      return i < 0 ? 0 : i * REVEAL_ROW_H
    },
  })

  return () => {
    for (const [k, proto, desc] of saved) Object.defineProperty(proto, k, desc)
  }
}

describe('openScrollTopFor', () => {
  const base = { scrollTop: 0, clientHeight: 400, scrollHeight: 4000, rowHeight: 44 }

  it('leaves the viewport alone when the row is already comfortably in view', () => {
    expect(openScrollTopFor({ ...base, rowTop: 120 })).toBeNull()
  })

  it('centers a row below the fold', () => {
    // 1320 − (400 − 44)/2 = 1142.
    expect(openScrollTopFor({ ...base, rowTop: 1320 })).toBe(1142)
  })

  it('is idempotent — fed its own output it reports no further scroll', () => {
    expect(openScrollTopFor({ ...base, scrollTop: 1142, rowTop: 1320 })).toBeNull()
  })

  it('scrolls a row that is visible but tucked under the sticky section header', () => {
    // 20px below the container top: on screen, but behind a sticky header.
    expect(openScrollTopFor({ ...base, scrollTop: 1300, rowTop: 1320 })).toBe(1142)
  })

  it('clamps to the top of the list — a near-top selection opens on the top, not centered', () => {
    expect(openScrollTopFor({ ...base, rowTop: 60 })).toBeNull()
  })

  it('clamps to the bottom of the scroll range for a selection near the end', () => {
    expect(openScrollTopFor({ ...base, rowTop: 3900 })).toBe(3600)
  })

  it('keeps the row on screen in a viewport barely taller than one row', () => {
    // room = 60 − 44 = 16, so the 40px header inset is itself clamped away.
    expect(openScrollTopFor({ ...base, clientHeight: 60, rowTop: 500 })).toBe(484)
  })

  it('bails when nothing has been laid out — which is why every other test in this file is unaffected', () => {
    expect(openScrollTopFor({ ...base, clientHeight: 0, rowTop: 1320 })).toBeNull()
  })
})

describe('<ModelPicker>', () => {
  beforeEach(() => {
    chainNodes.mockReset()
    nodeDetails.mockReset()
    fakeSession = {
      warmRecord: { selectedOperatorId: null, selectedModelId: null },
      setSelectedModel: vi.fn(),
    }
  })

  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
  })

  it('renders one row per unique model with the per-row default operator rate; click commits the pair atomically and closes the dialog', async () => {
    const op1 = makeOperator(1n, 'http://op1.example')
    const op2 = makeOperator(2n, 'http://op2.example')
    chainNodes.mockResolvedValue([op1, op2])
    nodeDetails.mockImplementation(async (url: string) => {
      if (url === 'http://op1.example') {
        return aggregate([
          [
            'glm-4.6',
            {
              inputUsdPer1m: 1.5,
              outputUsdPer1m: 6.0,
              contextWindow: 128000,
            },
          ],
        ])
      }
      // op2 also serves glm-4.6 — same model id, different price.
      return aggregate([['glm-4.6', { inputUsdPer1m: 4.0, outputUsdPer1m: 10.0 }]])
    })

    render(
      <Wrapper>
        <ModelPicker />
      </Wrapper>,
    )

    const dialog = await openDialog()
    const list = await within(dialog).findByTestId('model-picker-list')
    const rows = await within(list).findAllByTestId('model-picker-row')
    expect(rows).toHaveLength(1) // dedup: glm-4.6 appears once
    const row = rows[0]
    expect(row.dataset.modelId).toBe('glm-4.6')
    // Default operator is op1 (lower input price).
    expect(row.dataset.operatorId).toBe('1')
    // Rate display reflects the default operator's rates, not op2's.
    const rate = within(row).getByTestId('model-picker-row-rate')
    expect(rate.textContent).toContain('1.50')
    expect(rate.textContent).toContain('6.00')

    // A committed pick also fires the composer-focus signal so the cursor
    // lands back in the textarea (no re-click needed). The picker emits it
    // from the dialog's `onCloseAutoFocus`, replacing Radix's default
    // focus-return-to-trigger — so the trigger never reclaims the ring.
    const focusSignal = vi.fn()
    window.addEventListener(FOCUS_COMPOSER_EVENT, focusSignal)

    // Click commits both fields atomically and clears auto-mode posture
    // (selecting a specific model takes the conversation off auto mode).
    fireEvent.click(row)
    expect(fakeSession.setSelectedModel).toHaveBeenCalledWith({
      operatorId: 1n,
      modelId: 'glm-4.6',
      autoMode: false,
      requireTee: false,
    })
    // Dialog closes after selection.
    await waitFor(() => expect(screen.queryByTestId('model-picker-dialog')).toBeNull())
    await waitFor(() => expect(focusSignal).toHaveBeenCalled())
    window.removeEventListener(FOCUS_COMPOSER_EVENT, focusSignal)
  })

  it('opens (and re-closes) on the global toggle signal, so the Cmd/Ctrl+Shift+M hotkey can drive it', async () => {
    chainNodes.mockResolvedValue([makeOperator(1n, 'http://op.example')])
    nodeDetails.mockResolvedValue(
      aggregate([['glm-4.6', { inputUsdPer1m: 1.5, outputUsdPer1m: 6.0 }]]),
    )

    render(
      <Wrapper>
        <ModelPicker />
      </Wrapper>,
    )

    // Wait for the picker to mount (the router renders children async), so
    // its window-event listener is registered before we dispatch.
    await screen.findByTestId('model-picker-toggle')

    // Closed until the signal fires — the trigger button is never clicked.
    expect(screen.queryByTestId('model-picker-dialog')).toBeNull()

    // The layout's Cmd/Ctrl+Shift+M handler dispatches this window event
    // (see model-picker-signal.ts); the picker subscribes and opens with
    // its search field, ready for type-to-filter → Enter-to-pick.
    act(() => {
      window.dispatchEvent(new Event(TOGGLE_MODEL_PICKER_EVENT))
    })
    const dialog = await screen.findByTestId('model-picker-dialog')
    expect(within(dialog).getByPlaceholderText('Search models')).toBeTruthy()

    // Same signal toggles it back closed.
    act(() => {
      window.dispatchEvent(new Event(TOGGLE_MODEL_PICKER_EVENT))
    })
    await waitFor(() => expect(screen.queryByTestId('model-picker-dialog')).toBeNull())
  })

  it('flyout pages each serving operator with its own image price; committing a non-default operator commits THAT (operator, model) pair', async () => {
    // Image tools OFF (budget 0) so the cheaper toolless op1 stays the row
    // default — otherwise the image-tool partition would promote op2. The
    // per-operator image PRICE is independent of the budget (it reads the
    // operator's own rate), so it still surfaces op2's capability for discovery.
    localStorage.setItem('hayai:maxImagesPerRequest', '0')
    const op1 = makeOperator(1n, 'http://op1.example')
    const op2 = makeOperator(2n, 'http://op2.example')
    chainNodes.mockResolvedValue([op1, op2])
    nodeDetails.mockImplementation(async (url: string) => {
      if (url === 'http://op1.example') {
        // Cheaper, no image tools → deterministic row default.
        return aggregate([['gemma', { inputUsdPer1m: 0.5, outputUsdPer1m: 5 }]])
      }
      // Pricier, but offers the in-loop image-generation tool.
      return aggregate([
        ['gemma', { inputUsdPer1m: 5, outputUsdPer1m: 25, imageToolRateMicroUsdc: 80000 }],
      ])
    })

    render(
      <Wrapper>
        <ModelPicker />
      </Wrapper>,
    )

    const dialog = await openDialog()
    const row = await within(dialog).findByTestId('model-picker-row')
    // Default is op1 (cheaper, image tools off). Rows carry no badges
    // post-redesign — capability disclosure lives on the detail surface.
    expect(row.dataset.operatorId).toBe('1')
    expect(within(row).queryByTestId('model-picker-row-modality')).toBeNull()

    // Hover the row; the flyout detail card opens after the 100ms
    // hover-intent delay (real timers — findBy polls past it).
    armFlyoutHover(row)
    fireEvent.mouseEnter(row)
    const card = await screen.findByTestId('model-picker-flyout', undefined, { timeout: 2000 })

    // Wait for op2's probe to resolve so both serving operators are in the pager.
    await within(card).findByTestId('model-picker-detail-operator-next')

    // The model has token pricing (both ops) AND image tools (op2), so the
    // Tokens / Image segmented pill is present; switch to Image to read the
    // per-operator per-image caps.
    fireEvent.click(within(card).getByTestId('model-picker-detail-pricing-tab-image'))

    // Page to op2 — its in-loop generation tool cap = 80_000 microUSDC = $0.08,
    // truthful per-operator. Edit is unoffered, so that row is simply absent.
    pageFlyoutTo(card, '2')
    expect(within(card).getByTestId('model-picker-image-price-generate').textContent).toContain(
      '$0.08',
    )
    expect(within(card).queryByTestId('model-picker-image-price-edit')).toBeNull()

    // Committing while op2 is the viewed operator selects the NON-default
    // (op2, gemma) pair atomically — same path the old per-operator list took.
    fireEvent.click(within(card).getByTestId('model-picker-detail-use-operator'))
    expect(fakeSession.setSelectedModel).toHaveBeenCalledWith({
      operatorId: 2n,
      modelId: 'gemma',
      autoMode: false,
      requireTee: false,
    })
    await waitFor(() => expect(screen.queryByTestId('model-picker-dialog')).toBeNull())
    localStorage.removeItem('hayai:maxImagesPerRequest')
  })

  it('opening the flyout fires the §5b drill-in per serving operator and the digest chip picks up the resolved weights_digest_trust', async () => {
    const op1 = makeOperator(1n, 'http://op1.example')
    const op2 = makeOperator(2n, 'http://op2.example')
    chainNodes.mockResolvedValue([op1, op2])
    const digest = `sha256:${'a'.repeat(64)}`
    nodeDetails.mockImplementation(async () =>
      aggregate([['gemma', { inputUsdPer1m: 1, outputUsdPer1m: 2, weightsDigest: digest }]]),
    )
    // op1 is node-supervised (provider:local, strongest tier); op2 merely
    // pinned it (weakest tier) — the drill-in must resolve each independently.
    fetchModelDeepDetails.mockImplementation(async (baseUrl: string) => ({
      inputModalities: ['text'],
      outputModalities: ['text'],
      weightsDigest: digest,
      weightsDigestTrust: baseUrl === 'http://op1.example' ? 'node_supervised' : 'operator_pinned',
    }))

    render(
      <Wrapper>
        <ModelPicker />
      </Wrapper>,
    )

    const dialog = await openDialog()
    const row = await within(dialog).findByTestId('model-picker-row')
    armFlyoutHover(row)
    fireEvent.mouseEnter(row)
    const card = await screen.findByTestId('model-picker-flyout', undefined, { timeout: 2000 })

    // Bounded fan-out: exactly one drill-in call per serving operator, each
    // scoped to that operator's own baseUrl.
    await waitFor(() => expect(fetchModelDeepDetails).toHaveBeenCalledTimes(2))
    const calledUrls = fetchModelDeepDetails.mock.calls.map((c) => c[0]).sort()
    expect(calledUrls).toEqual(['http://op1.example', 'http://op2.example'])

    // The weights badge rides the VIEWED operator; page to each and assert its
    // independently-resolved trust label. Deliberately not a `title` assertion:
    // the detail lives in a real popup with structured content, which a test can
    // open and read — a `title` attribute is where it used to go to die.
    pageFlyoutTo(card, '1')
    await waitFor(() =>
      expect(
        within(card).getByTestId('model-picker-detail-operator-digest').getAttribute('data-tone'),
      ).toBe('node_supervised'),
    )
    expect((await openWeightsDetail(card)).textContent).toContain('node-verified locally')

    pageFlyoutTo(card, '2')
    await waitFor(() =>
      expect(
        within(card).getByTestId('model-picker-detail-operator-digest').getAttribute('data-tone'),
      ).toBe('operator_pinned'),
    )
    expect((await openWeightsDetail(card)).textContent).toContain(
      'operator-declared pin, not locally verified',
    )
  })

  // Opens the weights badge's popup and returns its content node. The detail
  // (tier, registry verdict, contradictions, full hash, the trust ceiling) lives
  // there rather than on the badge, which carries only the tone, glyph and short
  // hash — see OperatorWeightsSummary.
  async function openWeightsDetail(card: HTMLElement): Promise<HTMLElement> {
    fireEvent.pointerEnter(within(card).getByTestId('model-picker-detail-operator-digest'))
    return await screen.findByTestId('model-picker-detail-operator-digest-detail', undefined, {
      timeout: 2000,
    })
  }

  // The regression this exists for: the weights summary used to live INSIDE the
  // operator pager, which only renders at 2+ serving operators. A model served
  // by ONE operator — the common self-hosted case, and the only one a runtime
  // attestation can describe — therefore rendered nothing at all: no digest, no
  // tier, no registry verdict, not even a tooltip to hover.
  it('shows the weights summary for a model with a SINGLE serving operator', async () => {
    chainNodes.mockResolvedValue([makeOperator(1n, 'http://op1.example')])
    const digest = `sha256:${'b'.repeat(64)}`
    // `source` rides the LEAN list (it is the cross-operator identity key), while
    // the tier / registry verdict / matched path are deep-only — the blob link
    // needs one of each, so this fixture has to carry them in the right place.
    nodeDetails.mockImplementation(async () =>
      aggregate([
        [
          'gemma',
          {
            inputUsdPer1m: 1,
            outputUsdPer1m: 2,
            weightsDigest: digest,
            source: 'hf:unsloth/Qwen3-8B-GGUF@main',
          },
        ],
      ]),
    )
    fetchModelDeepDetails.mockImplementation(async () => ({
      inputModalities: ['text'],
      outputModalities: ['text'],
      weightsDigest: digest,
      weightsDigestTrust: 'runtime_attested',
      weightsRegistryMatch: 'matched',
      weightsRegistryPath: 'Qwen3-8B-Q8_0.gguf',
    }))

    render(
      <Wrapper>
        <ModelPicker />
      </Wrapper>,
    )

    const dialog = await openDialog()
    const row = await within(dialog).findByTestId('model-picker-row')
    armFlyoutHover(row)
    fireEvent.mouseEnter(row)
    const card = await screen.findByTestId('model-picker-flyout', undefined, { timeout: 2000 })

    // One operator means the `Served by …` identity line, not the pager — so
    // this pins that the badge is rendered by BOTH branches, not just the pager
    // it originally lived in.
    expect(within(card).queryByTestId('model-picker-detail-operator-next')).toBeNull()
    await waitFor(() => {
      const identity = within(card).getByTestId('model-picker-detail-operator')
      // Inline on the operator line — it describes the NODE answering, not the
      // model, and costs no extra row.
      const chip = within(identity).getByTestId('model-picker-detail-operator-digest')
      expect(chip.textContent).toContain('bbbbbbbb')
      // Nothing contradicts anything here, so the badge stays un-alarmed…
      expect(chip.getAttribute('data-caution')).toBe('false')
      // …and the tier drives the tone, so a hashed-locally tier is visually
      // distinct from a typed-in pin rather than sharing one grey.
      expect(chip.getAttribute('data-tone')).toBe('runtime_attested')
      expect(chip.className).toContain('emerald')
      // A matched artifact makes the badge a link to the file's own registry
      // page — the one place that prints the same hash, so the claim is
      // checkable rather than merely asserted.
      expect(chip.getAttribute('href')).toBe(
        'https://huggingface.co/unsloth/Qwen3-8B-GGUF/blob/main/Qwen3-8B-Q8_0.gguf',
      )
    })

    const detail = await openWeightsDetail(card)
    expect(detail.textContent).toContain('runtime-verified when last checked')
    expect(detail.textContent).toContain('matches its source repo')
    // The ceiling travels with the evidence, wherever the evidence is shown.
    expect(detail.textContent).toContain('not that the served bytes are proven')
  })

  // A digest rides the LEAN catalog list while the tier and registry verdict
  // need the per-operator drill-in, so an operator that publishes a digest but
  // no provenance renders a bare hash — indistinguishable from a fetch still in
  // flight. Saying which is what makes "is my node not reporting it, or is the
  // UI not showing it?" answerable from the screen.
  it('says provenance is unreported when the drill-in settles without a tier', async () => {
    chainNodes.mockResolvedValue([makeOperator(1n, 'http://op1.example')])
    const digest = `sha256:${'d'.repeat(64)}`
    nodeDetails.mockImplementation(async () =>
      aggregate([['gemma', { inputUsdPer1m: 1, outputUsdPer1m: 2, weightsDigest: digest }]]),
    )
    // An older node, or one whose ?expand=digest answered without the block.
    fetchModelDeepDetails.mockImplementation(async () => ({
      inputModalities: ['text'],
      outputModalities: ['text'],
      weightsDigest: digest,
    }))

    render(
      <Wrapper>
        <ModelPicker />
      </Wrapper>,
    )

    const dialog = await openDialog()
    const row = await within(dialog).findByTestId('model-picker-row')
    armFlyoutHover(row)
    fireEvent.mouseEnter(row)
    const card = await screen.findByTestId('model-picker-flyout', undefined, { timeout: 2000 })

    await waitFor(() => {
      const chip = within(card).getByTestId('model-picker-detail-operator-digest')
      expect(chip.textContent).toContain('dddddddd')
      expect(chip.getAttribute('data-tone')).toBe('unknown')
      // No matched artifact, so no link — a model-card link would not settle
      // the claim, and pretending otherwise is worse than no link.
      expect(chip.getAttribute('href')).toBeNull()
    })
    expect((await openWeightsDetail(card)).textContent).toContain(
      'This node reported no provenance for the digest.',
    )
  })

  // The unverifiable branch used to render `<span …></span>` — a zero-width
  // element whose only content was a `title`, so it could not be seen OR
  // hovered. Every reason enum now has a label and the line is real text.
  it('renders the unverifiable verdict with a readable reason', async () => {
    chainNodes.mockResolvedValue([makeOperator(1n, 'http://op1.example')])
    nodeDetails.mockImplementation(async () =>
      aggregate([['gemma', { inputUsdPer1m: 1, outputUsdPer1m: 2, weightsUnverifiable: true }]]),
    )
    fetchModelDeepDetails.mockImplementation(async () => ({
      inputModalities: ['text'],
      outputModalities: ['text'],
      weightsUnverifiable: true,
      weightsUnverifiableReason: 'split_weights',
    }))

    render(
      <Wrapper>
        <ModelPicker />
      </Wrapper>,
    )

    const dialog = await openDialog()
    const row = await within(dialog).findByTestId('model-picker-row')
    armFlyoutHover(row)
    fireEvent.mouseEnter(row)
    const card = await screen.findByTestId('model-picker-flyout', undefined, { timeout: 2000 })

    const badge = await waitFor(() =>
      within(card).getByTestId('model-picker-detail-operator-unverifiable'),
    )
    expect(badge.textContent).toContain('unverifiable')
    fireEvent.pointerEnter(badge)
    const detail = await screen.findByTestId(
      'model-picker-detail-operator-unverifiable-detail',
      undefined,
      { timeout: 2000 },
    )
    // Never the raw enum on screen.
    expect(detail.textContent).toContain('multi-part weight set, no single-file digest')
    expect(detail.textContent).not.toContain('split_weights')
  })

  // Opens the retention badge's popup and returns its content node. The badge
  // itself carries one word; the sentence a payer can act on, and the caveat
  // about what the tier does NOT cover, live in the popup.
  async function openRetentionDetail(card: HTMLElement): Promise<HTMLElement> {
    fireEvent.pointerEnter(within(card).getByTestId('model-picker-detail-operator-retention'))
    return await screen.findByTestId('model-picker-detail-operator-retention-detail', undefined, {
      timeout: 2000,
    })
  }

  // Retention describes ONE node's deployment, so two operators serving the same
  // model legitimately sit on different rungs and the badge has to follow the
  // viewed operator. Reading the row's own entry instead would report the
  // default operator's posture for every operator in the pager.
  it('pages the retention badge with the viewed operator', async () => {
    const op1 = makeOperator(1n, 'http://op1.example')
    const op2 = makeOperator(2n, 'http://op2.example')
    chainNodes.mockResolvedValue([op1, op2])
    nodeDetails.mockImplementation(async (baseUrl: string) =>
      aggregate([
        [
          'gemma',
          {
            inputUsdPer1m: 1,
            outputUsdPer1m: 2,
            // op1 keeps the prompt on the box but nothing checks its logging;
            // op2 ships it to a provider that affirms non-retention per
            // response. The pair the evidence ordering surprises people with.
            retention: baseUrl === 'http://op1.example' ? 'no_upstream' : 'upstream_confirmed',
          },
        ],
      ]),
    )
    fetchModelDeepDetails.mockImplementation(async () => ({
      inputModalities: ['text'],
      outputModalities: ['text'],
    }))

    render(
      <Wrapper>
        <ModelPicker />
      </Wrapper>,
    )

    const dialog = await openDialog()
    const row = await within(dialog).findByTestId('model-picker-row')
    armFlyoutHover(row)
    fireEvent.mouseEnter(row)
    const card = await screen.findByTestId('model-picker-flyout', undefined, { timeout: 2000 })
    await within(card).findByTestId('model-picker-detail-operator-next')

    // Scoped through the identity node the pager returns, not through `card`.
    // The single-operator test scopes this way and so pins the badge's
    // placement; every pager test used `within(card)`, letting the badge leave
    // the operator identity line — the thing its own prop doc says it must ride —
    // while still paging correctly.
    const identity = pageFlyoutTo(card, '1')
    await waitFor(() => {
      const badge = within(identity).getByTestId('model-picker-detail-operator-retention')
      expect(badge.getAttribute('data-tier')).toBe('no_upstream')
      expect(badge.textContent).toContain('local only')
      // Asserted, not enforced — so the colour has to stay off even though this
      // is the posture most readers would call the most private one.
      //
      // Pinned POSITIVELY as well: `not.toContain('emerald')` is a ban on one
      // literal, and `text-green-600` / `text-teal-500` walk straight through it,
      // painting an unbacked tier in the same reassuring colour as a checked one.
      expect(badge.className).not.toContain('emerald')
      expect(badge.className).toContain('text-muted-foreground')
      expect(badge.className).toContain('bg-muted')
      expect(badge.getAttribute('data-tone')).toBe('asserted')
      expect(badge.getAttribute('aria-label')).toBe('No upstream provider')
    })
    expect((await openRetentionDetail(card)).textContent).toContain('never leaves the node')

    pageFlyoutTo(card, '2')
    await waitFor(() => {
      const badge = within(card).getByTestId('model-picker-detail-operator-retention')
      expect(badge.getAttribute('data-tier')).toBe('upstream_confirmed')
      expect(badge.textContent).toContain('confirmed')
      expect(badge.className).toContain('emerald')
      // The dark half of the pair, which the light one does not imply — an
      // emerald-700 pill on a dark background is unreadable, so the evidence
      // signal disappears for half the users.
      expect(badge.className).toContain('dark:text-emerald-300')
      expect(badge.getAttribute('data-tone')).toBe('mechanism')
      expect(badge.getAttribute('aria-label')).toBe('Not retained upstream (confirmed)')
    })
    expect((await openRetentionDetail(card)).textContent).toContain(
      'refuses any response that does not',
    )
  })

  /** Asserts the operator identity block stacks: the name on one line, both
   *  badges together on a later one.
   *
   *  Shared by the pager and the single-operator branch because the failure was
   *  the same shape in both and each fixed it separately — the pager squeezed
   *  the name to zero width on one non-wrapping row, the identity line wrapped
   *  mid-pair and orphaned the second pill under a half-empty line. Nothing
   *  else in this file can see either: folding the badges back onto the name's
   *  line changes neither their content, their tone, nor which operator they
   *  page with, so the whole retention/weights suite stays green through the
   *  exact regression. */
  function expectStackedIdentity(identity: HTMLElement) {
    /** The direct child of the identity block that `el` sits on — i.e. its row. */
    const lineOf = (el: HTMLElement) => {
      const line = el.closest('[data-testid="model-picker-detail-operator"] > *')
      if (!line) throw new Error('element is not inside the operator identity block')
      return line
    }
    const nameLine = lineOf(within(identity).getByTestId('model-picker-detail-operator-name'))
    const weights = within(identity).getByTestId('model-picker-detail-operator-unverifiable')
    const retention = within(identity).getByTestId('model-picker-detail-operator-retention')

    // Both badges together, on a line that is NOT the name's…
    expect(lineOf(weights)).toBe(lineOf(retention))
    expect(lineOf(weights)).not.toBe(nameLine)
    // …stacked, not merely separate elements. The DOM split alone is not the
    // fix: without `flex-col` the two rows lay out side by side again and the
    // name is squeezed exactly as before, while every assertion here still
    // passes. jsdom computes no layout, so the class is the only observable.
    expect(identity.className).toContain('flex-col')
    // …and BELOW it, so they read as an annotation on the operator named above
    // rather than a caption for the pricing table below.
    expect(nameLine.compareDocumentPosition(lineOf(weights))).toBe(Node.DOCUMENT_POSITION_FOLLOWING)

    // The other half of the fix, also class-only in jsdom: without it a
    // still-narrow line compresses the pill below its own single unbreakable
    // word instead of wrapping, and the text spills out of the rounded
    // background.
    for (const pill of [weights, retention]) {
      expect(pill.className).toContain('shrink-0')
      expect(pill.className).toContain('whitespace-nowrap')
    }
  }

  /** Both pills at once — the widest the identity block ever gets, and the case
   *  that broke each branch. */
  function bothBadges() {
    nodeDetails.mockImplementation(async () =>
      aggregate([
        [
          'gemma',
          {
            inputUsdPer1m: 1,
            outputUsdPer1m: 2,
            retention: 'upstream_confirmed',
            weightsUnverifiable: true,
          },
        ],
      ]),
    )
    fetchModelDeepDetails.mockImplementation(async () => ({
      inputModalities: ['text'],
      outputModalities: ['text'],
      weightsUnverifiable: true,
    }))
  }

  it('keeps the operator name on its own line, above the badges (pager)', async () => {
    chainNodes.mockResolvedValue([
      makeOperator(1n, 'http://op1.example'),
      makeOperator(2n, 'http://op2.example'),
    ])
    bothBadges()

    render(
      <Wrapper>
        <ModelPicker />
      </Wrapper>,
    )

    const dialog = await openDialog()
    const row = await within(dialog).findByTestId('model-picker-row')
    armFlyoutHover(row)
    fireEvent.mouseEnter(row)
    const card = await screen.findByTestId('model-picker-flyout', undefined, { timeout: 2000 })
    const identity = await waitFor(() => {
      const node = pageFlyoutTo(card, '1')
      within(node).getByTestId('model-picker-detail-operator-retention')
      return node
    })

    expectStackedIdentity(identity)
  })

  it('keeps the operator name on its own line, above the badges (single operator)', async () => {
    chainNodes.mockResolvedValue([makeOperator(1n, 'http://op1.example')])
    bothBadges()

    render(
      <Wrapper>
        <ModelPicker />
      </Wrapper>,
    )

    const dialog = await openDialog()
    const row = await within(dialog).findByTestId('model-picker-row')
    armFlyoutHover(row)
    fireEvent.mouseEnter(row)
    const card = await screen.findByTestId('model-picker-flyout', undefined, { timeout: 2000 })
    // The `Served by …` branch, not the pager — the two lay the block out with
    // separate code, so passing in one proves nothing about the other.
    expect(within(card).queryByTestId('model-picker-detail-operator-next')).toBeNull()
    const identity = await waitFor(() => {
      const node = within(card).getByTestId('model-picker-detail-operator')
      within(node).getByTestId('model-picker-detail-operator-retention')
      return node
    })

    expectStackedIdentity(identity)
  })

  // `operator_declared` was rendered by NO test — the only tier at
  // (mechanismBacked: false, staysLocal: false), which is what let a nearby
  // boolean stand in for `staysLocal` undetected: the two expressions agree on
  // every other tier. It is also the rung most in need of rendering, being the
  // weakest claim the wire can carry.
  it('renders the operator-declared tier, the one no other case reaches', async () => {
    chainNodes.mockResolvedValue([makeOperator(1n, 'http://op1.example')])
    nodeDetails.mockImplementation(async () =>
      aggregate([
        ['gemma', { inputUsdPer1m: 1, outputUsdPer1m: 2, retention: 'operator_declared' }],
      ]),
    )
    fetchModelDeepDetails.mockImplementation(async () => ({
      inputModalities: ['text'],
      outputModalities: ['text'],
    }))

    render(
      <Wrapper>
        <ModelPicker />
      </Wrapper>,
    )

    const dialog = await openDialog()
    const row = await within(dialog).findByTestId('model-picker-row')
    armFlyoutHover(row)
    fireEvent.mouseEnter(row)
    const card = await screen.findByTestId('model-picker-flyout', undefined, { timeout: 2000 })

    const badge = await waitFor(() =>
      within(card).getByTestId('model-picker-detail-operator-retention'),
    )
    expect(badge.textContent).toContain('declared')
    // The prompt DOES leave the box here, and nothing checks that it isn't kept.
    expect(glyphOf(badge)).toBe('lucide-eye-off')
    expect(badge.querySelector('[data-glyph]')?.getAttribute('data-glyph')).toBe('leaves')
    expect(badge.className).toContain('text-muted-foreground')
    expect(badge.className).not.toContain('emerald')
    expect(badge.getAttribute('aria-label')).toBe('Not retained (operator’s word)')

    const detail = await openRetentionDetail(card)
    expect(
      within(detail).getByTestId('model-picker-detail-retention-upstream').textContent,
    ).toContain('their assertion, shown as one')
  })

  // The badge has to render in the single-operator branch too — the weights one
  // originally did not, and lived only inside the pager. And the node-side line
  // must ride along wherever it renders: every tier but the TEE one describes
  // the DESTINATION, so an emerald badge alone reads as vouching for the node.
  it('shows the retention badge and its node-side caveat for a single serving operator', async () => {
    chainNodes.mockResolvedValue([makeOperator(1n, 'http://op1.example')])
    nodeDetails.mockImplementation(async () =>
      aggregate([
        ['gemma', { inputUsdPer1m: 1, outputUsdPer1m: 2, retention: 'upstream_enforced' }],
      ]),
    )
    fetchModelDeepDetails.mockImplementation(async () => ({
      inputModalities: ['text'],
      outputModalities: ['text'],
    }))

    render(
      <Wrapper>
        <ModelPicker />
      </Wrapper>,
    )

    const dialog = await openDialog()
    const row = await within(dialog).findByTestId('model-picker-row')
    armFlyoutHover(row)
    fireEvent.mouseEnter(row)
    const card = await screen.findByTestId('model-picker-flyout', undefined, { timeout: 2000 })

    expect(within(card).queryByTestId('model-picker-detail-operator-next')).toBeNull()
    await waitFor(() => {
      const identity = within(card).getByTestId('model-picker-detail-operator')
      const badge = within(identity).getByTestId('model-picker-detail-operator-retention')
      expect(badge.textContent).toContain('enforced')
      expect(badge.className).toContain('emerald')
      // The only tier whose label no other test pinned to a literal — and
      // `label` IS the accessible name, so an overclaim here ("Not retained",
      // "Fully private") is invisible to sighted review by construction and
      // names none of the banned words the copy scan looks for.
      expect(badge.getAttribute('aria-label')).toBe('Not retained upstream (enforced)')
      // The base pill classes, which nothing read: without them the badge stops
      // being a pill and loses its hover affordance.
      expect(badge.className).toContain('rounded-full')
      expect(badge.className).toContain('cursor-help')
      // The glyph is decorative — its meaning is carried by the word and the
      // aria-label — so it must not be announced a second time.
      expect(badge.querySelector('svg')?.getAttribute('aria-hidden')).toBe('true')
    })

    const detail = await openRetentionDetail(card)
    // The two sentences must be SEPARATE elements, not one merged span: reading
    // the container's textContent cannot tell them apart, so the node-side
    // caveat could be merged into the reassurance it is supposed to qualify.
    expect(
      within(detail).getByTestId('model-picker-detail-retention-upstream').textContent,
    ).toContain('requires zero data retention on every request')
    const nodeSide = within(detail).getByTestId('model-picker-detail-retention-nodeside')
    expect(nodeSide.textContent).toContain('operator’s commitment')
    // Muted, because it is a caveat rather than more reassurance.
    expect(nodeSide.className).toContain('text-muted-foreground')
    // Absent by default: this operator advertises no web tool, so nothing the
    // user could switch on would egress here. See the egress cases below.
    expect(within(detail).queryByTestId('model-picker-detail-retention-tool-egress')).toBeNull()
  })

  // The egress caveat is TIER-NEUTRAL and gated on TWO things, and each half
  // alone prints a sentence about an egress that cannot happen: the switch is
  // default-ON, so without the advert check it would fire on every node
  // including ones serving no web tool; and the advert alone is true for a user
  // who turned search off, whose request carries no tool at all.
  //
  // Asserted on `upstream_confirmed` deliberately — the xAI rung, which is what
  // a CONFIDENTIAL attested_passthrough node advertises. Pinning this on
  // `tee_attested` instead would pass while the shipped Phala shape showed
  // nothing, which is exactly the hole a tier-specific string leaves.
  describe('caller-initiated tool egress caveat', () => {
    // `/v1/zs/details` advertises these TYPE-ONLY (SPEC § 3d).
    const advert = (type: string): ZsBuiltinToolEntry => ({ type })
    const webSearchAdvert = [advert('zs_web_search')]

    async function openDetailFor(builtinTools: ZsBuiltinToolEntry[]): Promise<HTMLElement> {
      chainNodes.mockResolvedValue([makeOperator(1n, 'http://op1.example')])
      nodeDetails.mockImplementation(async () =>
        aggregate(
          [['gemma', { inputUsdPer1m: 1, outputUsdPer1m: 2, retention: 'upstream_confirmed' }]],
          builtinTools,
        ),
      )
      fetchModelDeepDetails.mockImplementation(async () => ({
        inputModalities: ['text'],
        outputModalities: ['text'],
      }))
      render(
        <Wrapper>
          <ModelPicker />
        </Wrapper>,
      )
      const dialog = await openDialog()
      const row = await within(dialog).findByTestId('model-picker-row')
      armFlyoutHover(row)
      fireEvent.mouseEnter(row)
      const card = await screen.findByTestId('model-picker-flyout', undefined, { timeout: 2000 })
      return await openRetentionDetail(card)
    }

    it('shows it when the switch is on and the node serves a web tool', async () => {
      setWebSearchEnabled(true)
      const detail = await openDetailFor(webSearchAdvert)
      const egress = within(detail).getByTestId('model-picker-detail-retention-tool-egress')
      expect(egress.textContent).toContain('sends your query out to the web')
      // Its OWN paragraph, muted — folded into the node-side line it would read
      // as part of the reassurance it exists to qualify.
      expect(egress.tagName).toBe('P')
      expect(egress.className).toContain('text-muted-foreground')
      // And it must not have rewritten the tier beside it: the xAI ZDR claim is
      // unaffected by a tool the caller added.
      expect(
        within(detail).getByTestId('model-picker-detail-retention-upstream').textContent,
      ).toContain('confirms zero data retention')
    })

    it('hides it when the user turned web search off', async () => {
      setWebSearchEnabled(false)
      const detail = await openDetailFor(webSearchAdvert)
      expect(within(detail).queryByTestId('model-picker-detail-retention-tool-egress')).toBeNull()
    })

    it('hides it when the node advertises no web tool, switch on', async () => {
      setWebSearchEnabled(true)
      const detail = await openDetailFor([advert('zs_get_time')])
      expect(within(detail).queryByTestId('model-picker-detail-retention-tool-egress')).toBeNull()
    })
  })

  // The DESTINATION axis, asserted through the DOM. The unit test on
  // retentionToneFor pins the pure function, but nothing downstream read its
  // Icon — so the glyph could be derived from the tier's RANK, or dropped
  // outright, with that test still green. A rank-derived glyph inverts four of
  // the five tiers: the two that ship the prompt to a third party would claim it
  // never leaves the box.
  it('renders the glyph from the destination axis, not from the tier rank', async () => {
    chainNodes.mockResolvedValue([
      makeOperator(1n, 'http://op1.example'),
      makeOperator(2n, 'http://op2.example'),
      makeOperator(3n, 'http://op3.example'),
    ])
    // Ranks 1, 3 and 4. A rank ramp gives all three different glyphs; the
    // destination axis gives ranks 1 and 4 the SAME one and rank 3 the other.
    //
    // Deliberately NOT rank 0. `tee_attested` cannot be rendered from a node's
    // advertisement any more — it is demoted to `no_upstream` unless this
    // browser verified the node's evidence — so putting it here would compare
    // `no_upstream` against itself and assert nothing. The pair below is the
    // same property one rung down.
    const tierFor: Record<string, string> = {
      'http://op1.example': 'upstream_confirmed',
      'http://op2.example': 'no_upstream',
      'http://op3.example': 'operator_declared',
    }
    nodeDetails.mockImplementation(async (baseUrl: string) =>
      aggregate([['gemma', { inputUsdPer1m: 1, outputUsdPer1m: 2, retention: tierFor[baseUrl] }]]),
    )
    fetchModelDeepDetails.mockImplementation(async () => ({
      inputModalities: ['text'],
      outputModalities: ['text'],
    }))

    render(
      <Wrapper>
        <ModelPicker />
      </Wrapper>,
    )

    const dialog = await openDialog()
    const row = await within(dialog).findByTestId('model-picker-row')
    armFlyoutHover(row)
    fireEvent.mouseEnter(row)
    const card = await screen.findByTestId('model-picker-flyout', undefined, { timeout: 2000 })
    await within(card).findByTestId('model-picker-detail-operator-next')

    const glyphFor = async (operatorId: string, tier: string) => {
      pageFlyoutTo(card, operatorId)
      await waitFor(() =>
        expect(
          within(card)
            .getByTestId('model-picker-detail-operator-retention')
            .getAttribute('data-tier'),
        ).toBe(tier),
      )
      const badge = within(card).getByTestId('model-picker-detail-operator-retention')
      const glyph = badge.querySelector('[data-glyph]')
      if (!glyph) throw new Error(`no glyph rendered for ${tier}`)
      return glyph.getAttribute('data-glyph')
    }

    const confirmed = await glyphFor('1', 'upstream_confirmed')
    const local = await glyphFor('2', 'no_upstream')
    const declared = await glyphFor('3', 'operator_declared')

    // Ranks 1 and 4 — far apart, same destination, so the same glyph.
    expect(confirmed).toBe(declared)
    // Ranks 3 and 4 — adjacent, opposite destinations, so different glyphs.
    expect(local).not.toBe(declared)
  })

  // A NODE MUST NOT BE ABLE TO PAINT ITSELF ATTESTED. This one renders the
  // whole picker against a node that advertises `retention: tee_attested` while
  // nothing has verified it — the exact shape a `tee.mode: stub` node produces,
  // and previously the shape that earned the strongest chip in the panel on the
  // strength of a string the operator wrote.
  //
  // It is an END-TO-END test on purpose, and `deriveOperatorRetentionChip`'s
  // unit cases are not a substitute: the badge reads the demoted tier from four
  // places (word, colour, aria-label, `data-tier`) and every one of them could
  // go back to the wire value with that unit test still green. The unit test
  // proves the RULE; this proves the BADGE obeys it.
  //
  // The test after this one is its other half: the same claim from a node this
  // browser HAS attested keeps its tier.
  it('renders an unverified tee_attested claim as no_upstream, not as attested', async () => {
    chainNodes.mockResolvedValue([makeOperator(1n, 'http://op1.example')])
    nodeDetails.mockImplementation(async () =>
      aggregate([['gemma', { inputUsdPer1m: 1, outputUsdPer1m: 2, retention: 'tee_attested' }]]),
    )
    fetchModelDeepDetails.mockImplementation(async () => ({
      inputModalities: ['text'],
      outputModalities: ['text'],
    }))

    render(
      <Wrapper>
        <ModelPicker />
      </Wrapper>,
    )

    const dialog = await openDialog()
    const row = await within(dialog).findByTestId('model-picker-row')
    armFlyoutHover(row)
    fireEvent.mouseEnter(row)
    const card = await screen.findByTestId('model-picker-flyout', undefined, { timeout: 2000 })

    const badge = await waitFor(() =>
      within(card).getByTestId('model-picker-detail-operator-retention'),
    )
    // The word the node did NOT earn, in the place a reader actually looks.
    expect(badge.textContent).toContain('local only')
    expect(badge.textContent).not.toContain('attested')
    // `data-tier` is the only place a tier reaches the DOM, so it has to carry
    // the demoted value too — republishing `tee_attested` here would be
    // invisible on screen and is exactly what a scraper would read as the
    // verdict.
    expect(badge.getAttribute('data-tier')).toBe('no_upstream')
    // The evidence axis, asserted through BOTH colour sources by name. Matching
    // a bare "emerald" substring lets either one survive alone; the demotion has
    // to take the green off the whole pill.
    expect(badge.className).not.toContain('text-emerald-700')
    expect(badge.className).not.toContain('bg-emerald-500/10')
    expect(badge.className).toContain('text-muted-foreground')
    expect(badge.getAttribute('data-tone')).toBe('asserted')
    // The glyph and the colour carry meaning and neither reaches a screen
    // reader, so the accessible name is the fuller phrase.
    expect(badge.getAttribute('aria-label')).toBe('No upstream provider')
    // The SVG ACTUALLY RENDERED, not the sibling attribute. `data-glyph` and the
    // Icon component are two expressions of one predicate, pinned in two
    // different suites that never meet — so the element could be swapped for a
    // literal <EyeOff> and the attribute would keep reporting `local` while
    // every operator on screen showed "your prompt leaves the box".
    expect(glyphOf(badge)).toBe('lucide-hard-drive')
    expect(badge.querySelector('[data-glyph]')?.getAttribute('data-glyph')).toBe('local')

    const detail = await openRetentionDetail(card)
    // THE SENTENCE THAT MATTERS, and it states a FACT about this node rather
    // than a hypothetical about trusted execution environments in general. This
    // fixture advertises `retention: tee_attested` with no `tee` block at all, so
    // the node advertises no TEE — stronger and more useful than the conditional
    // caveat that used to render here, and what distinguishes it from a node whose
    // evidence merely has not been checked yet. "Advertise" and not "run in":
    // silence is all the wire gives us. It must specifically NOT carry the
    // attested sentence, which would
    // tell the reader the node cannot log their prompt on the strength of the
    // very claim we just refused. The word and the colour could both be demoted
    // correctly while this paragraph kept the wrong copy, and this paragraph is
    // the part a reader who opens the card actually reads.
    const nodeside = within(detail).getByTestId(
      'model-picker-detail-retention-nodeside',
    ).textContent
    expect(nodeside).toContain('does not advertise a trusted execution environment')
    expect(nodeside).toContain('operator’s commitment')
    expect(nodeside).not.toContain('cannot log your prompt')
    expect(nodeside).not.toContain('verified by this browser')
    // Two block-level paragraphs, in this order, visually separated. Querying by
    // testid and reading textContent cannot see either <p> become a <span> (the
    // two sentences then run together as one inline paragraph, which is the
    // merge the component comment forbids) or the caveat being printed ABOVE the
    // sentence it qualifies.
    const paras = detail.querySelectorAll('p')
    expect(paras.length).toBe(2)
    expect(paras[0].getAttribute('data-testid')).toBe('model-picker-detail-retention-upstream')
    expect(paras[1].getAttribute('data-testid')).toBe('model-picker-detail-retention-nodeside')
    expect(detail.className).toContain('space-y-1.5')
  })

  // Without this half, a badge that demoted `tee_attested` unconditionally would
  // pass the test above.
  it('keeps the tee_attested tier for a node this browser attested', async () => {
    chainNodes.mockResolvedValue([makeOperator(1n, 'http://op1.example')])
    nodeDetails.mockImplementation(async () => ({
      ...aggregate([['gemma', { inputUsdPer1m: 1, outputUsdPer1m: 2, retention: 'tee_attested' }]]),
      tee: fakeTeeStatus(),
    }))

    render(
      <Wrapper>
        <ModelPicker />
      </Wrapper>,
    )

    const dialog = await openDialog()
    const row = await within(dialog).findByTestId('model-picker-row')
    armFlyoutHover(row)
    fireEvent.mouseEnter(row)
    const card = await screen.findByTestId('model-picker-flyout', undefined, { timeout: 2000 })

    const badge = await waitFor(() =>
      within(card).getByTestId('model-picker-detail-operator-retention'),
    )
    expect(badge.getAttribute('data-tier')).toBe('tee_attested')
    expect(badge.getAttribute('aria-label')).toBe(retentionCopy('tee_attested')?.label)
    const nodeside = within(await openRetentionDetail(card)).getByTestId(
      'model-picker-detail-retention-nodeside',
    ).textContent
    expect(nodeside).toContain('verified by this browser')
  })

  // The class of the rendered glyph SVG — lucide stamps its component name, so
  // this is the one assertion that reads the pixels rather than a hook beside
  // them.
  function glyphOf(badge: HTMLElement): string {
    const cls = badge.querySelector('svg')?.getAttribute('class') ?? ''
    const hit = cls.split(/\s+/).find((c) => c.startsWith('lucide-'))
    if (!hit) throw new Error(`no lucide glyph rendered in the badge (class=${cls})`)
    return hit
  }

  // Absent means UNKNOWN, never "retains": most hosted passthroughs honestly
  // have no signal, and a warning there would punish the honest ones. So the
  // chip is NEUTRAL — muted, no alarm glyph, and its word says what is missing
  // rather than reading anything into it.
  //
  // An unrecognised value lands on the SAME chip, and that is the load-bearing
  // half: the field is node-authored, so a node inventing a reassuring tier must
  // get the fixed unstated copy rather than its own label. The two final
  // assertions are what pin that, and they are unchanged from when this state
  // rendered nothing at all — the chip is built to keep them passing verbatim,
  // which is why it emits no `data-tier`.
  //
  // The good operator is in the same render on purpose: it makes the other two
  // observable as the badge CHANGING rather than as it never having been there.
  it('renders a neutral not-stated chip for an absent tier, or one this build does not know', async () => {
    const ops = [
      makeOperator(1n, 'http://op1.example'),
      makeOperator(2n, 'http://op2.example'),
      makeOperator(3n, 'http://op3.example'),
    ]
    chainNodes.mockResolvedValue(ops)
    const retentionFor: Record<string, string | undefined> = {
      'http://op1.example': 'upstream_enforced',
      'http://op2.example': undefined,
      // A node inventing a tier that reads better than any real one.
      'http://op3.example': 'mathematically_impossible_to_retain',
    }
    nodeDetails.mockImplementation(async (baseUrl: string) =>
      aggregate([
        ['gemma', { inputUsdPer1m: 1, outputUsdPer1m: 2, retention: retentionFor[baseUrl] }],
      ]),
    )
    fetchModelDeepDetails.mockImplementation(async () => ({
      inputModalities: ['text'],
      outputModalities: ['text'],
    }))

    render(
      <Wrapper>
        <ModelPicker />
      </Wrapper>,
    )

    const dialog = await openDialog()
    const row = await within(dialog).findByTestId('model-picker-row')
    armFlyoutHover(row)
    fireEvent.mouseEnter(row)
    const card = await screen.findByTestId('model-picker-flyout', undefined, { timeout: 2000 })
    await within(card).findByTestId('model-picker-detail-operator-next')

    // Establish the tier badge in this render, so the two below are observable
    // as it CHANGING rather than as it never having been there.
    pageFlyoutTo(card, '1')
    await waitFor(() =>
      expect(
        within(card).getByTestId('model-picker-detail-operator-retention').textContent,
      ).toContain('enforced'),
    )
    expect(
      within(card).getByTestId('model-picker-detail-operator-retention').getAttribute('data-tone'),
    ).toBe('mechanism')

    // Absent, and invented, must reach the SAME neutral chip. Asserted on the
    // tone attribute as well as the word: the word alone would still pass if the
    // chip picked up the emerald "a mechanism checks this" treatment, which is
    // the reading it must never carry.
    for (const page of ['2', '3']) {
      pageFlyoutTo(card, page)
      await waitFor(() =>
        expect(
          within(card).getByTestId('model-picker-detail-operator-retention').textContent,
        ).toContain('not stated'),
      )
      expect(
        within(card)
          .getByTestId('model-picker-detail-operator-retention')
          .getAttribute('data-tone'),
      ).toBe('unstated')
    }
    // Never the raw invented string on screen, in any form. Asserted on the
    // ATTRIBUTE, because that is the only place the wire value reaches the DOM
    // (`data-tier`) — everything rendered comes from `copy.*`, so a textContent
    // ban could not fail under any mutation and read as a guard it was not.
    expect(card.querySelector('[data-tier]')).toBeNull()
    expect(card.textContent).not.toContain('mathematically_impossible_to_retain')
  })

  // Both contradictions are DIFFERENT claims and both must be stated: the peer
  // disagreement used to REPLACE the tier and registry text via the chip's
  // caution branch, so the rows carrying the most evidence showed the least.
  it('states the peer disagreement and the runtime self-contradiction alongside the tier', async () => {
    const op1 = makeOperator(1n, 'http://op1.example')
    const op2 = makeOperator(2n, 'http://op2.example')
    chainNodes.mockResolvedValue([op1, op2])
    const real = `sha256:${'a'.repeat(64)}`
    const odd = `sha256:${'c'.repeat(64)}`
    nodeDetails.mockImplementation(async (baseUrl: string) =>
      aggregate([
        [
          'gemma',
          {
            inputUsdPer1m: 1,
            outputUsdPer1m: 2,
            weightsDigest: baseUrl === 'http://op1.example' ? real : odd,
          },
        ],
      ]),
    )
    fetchModelDeepDetails.mockImplementation(async (baseUrl: string) =>
      baseUrl === 'http://op1.example'
        ? {
            inputModalities: ['text'],
            outputModalities: ['text'],
            weightsDigest: real,
            weightsDigestTrust: 'node_supervised',
            weightsRegistryMatch: 'matched',
          }
        : {
            inputModalities: ['text'],
            outputModalities: ['text'],
            weightsDigest: odd,
            weightsDigestTrust: 'runtime_attested',
            weightsRegistryMatch: 'mismatch',
            weightsDeclarationConflict: true,
          },
    )

    render(
      <Wrapper>
        <ModelPicker />
      </Wrapper>,
    )

    const dialog = await openDialog()
    const row = await within(dialog).findByTestId('model-picker-row')
    armFlyoutHover(row)
    fireEvent.mouseEnter(row)
    const card = await screen.findByTestId('model-picker-flyout', undefined, { timeout: 2000 })

    pageFlyoutTo(card, '2')
    await waitFor(() =>
      expect(
        within(card)
          .getByTestId('model-picker-detail-operator-digest')
          .getAttribute('data-caution'),
      ).toBe('true'),
    )
    // Amber overrides the tier: a contradicted runtime_attested is not a green
    // state, but the tier is still STATED rather than replaced.
    expect(
      within(card).getByTestId('model-picker-detail-operator-digest').getAttribute('data-tone'),
    ).toBe('alert')

    const text = (await openWeightsDetail(card)).textContent ?? ''
    expect(text).toContain('runtime-verified when last checked')
    expect(text).toContain('not published by its source repo')
    expect(text).toContain('Operators serving this model disagree on these weights.')
    expect(text).toContain(
      "This operator's own runtime reports loading a different artifact than they declared.",
    )
  })

  it('the detail card pairs the operator NFD name with its avatar and a profile link — and shows the name alone when the NFD sets no avatar', async () => {
    const op1 = { ...makeOperator(1n, 'http://op1.example'), nfdAppId: 7n }
    const op2 = { ...makeOperator(2n, 'http://op2.example'), nfdAppId: 8n }
    chainNodes.mockResolvedValue([op1, op2])
    nodeDetails.mockResolvedValue(aggregate([['gemma', { inputUsdPer1m: 1, outputUsdPer1m: 2 }]]))
    getNfdResolver.mockReturnValue({
      resolve: async (appId: bigint) =>
        appId === 7n
          ? {
              name: 'pictured.algo',
              appID: 7,
              properties: { userDefined: { avatar: 'ipfs://bafyavatarcid' } },
            }
          : { name: 'bare.algo', appID: 8, properties: { userDefined: {} } },
    })

    render(
      <Wrapper>
        <ModelPicker />
      </Wrapper>,
    )

    const dialog = await openDialog()
    const row = await within(dialog).findByTestId('model-picker-row')
    armFlyoutHover(row)
    fireEvent.mouseEnter(row)
    const card = await screen.findByTestId('model-picker-flyout', undefined, { timeout: 2000 })
    await within(card).findByTestId('model-picker-detail-operator-next')

    // op1's NFD carries an avatar: name + image, with ipfs:// rewritten to the
    // cached gateway (nfd-media.ts). The name links out to the NFD profile.
    await waitFor(() => {
      const center = pageFlyoutTo(card, '1')
      const label = within(center).getByTestId('model-picker-detail-operator-name')
      expect(label.textContent).toBe('pictured.algo')
      expect(label.tagName).toBe('A')
      expect(label.getAttribute('href')).toBe('https://nfd.example/name/pictured.algo')
      expect(label.getAttribute('target')).toBe('_blank')
      expect(within(center).getByTestId('operator-avatar-img').getAttribute('src')).toBe(
        'https://images.nf.domains/ipfs/bafyavatarcid',
      )
    })

    // op2's NFD has none: the name stands alone — no image, and no silhouette
    // placeholder either (these rows are too dense for a per-operator stand-in).
    // It is still a profile link; only the avatar is conditional.
    await waitFor(() => {
      const center = pageFlyoutTo(card, '2')
      const label = within(center).getByTestId('model-picker-detail-operator-name')
      expect(label.textContent).toBe('bare.algo')
      expect(label.getAttribute('href')).toBe('https://nfd.example/name/bare.algo')
      expect(within(center).queryByTestId('operator-avatar-img')).toBeNull()
      expect(within(center).queryByTestId('operator-avatar-fallback')).toBeNull()
    })
  })

  it('an operator with no NFD falls back to the abbreviated owner address — plain text, not a profile link', async () => {
    const op = makeOperator(1n, 'http://op.example')
    chainNodes.mockResolvedValue([op])
    nodeDetails.mockResolvedValue(aggregate([['gemma', { inputUsdPer1m: 1, outputUsdPer1m: 2 }]]))
    // Resolver installed but never consulted: nfdAppId 0n disables the query.
    getNfdResolver.mockReturnValue({ resolve: async () => ({ name: 'never.algo', appID: 1 }) })

    render(
      <Wrapper>
        <ModelPicker />
      </Wrapper>,
    )

    const dialog = await openDialog()
    const row = await within(dialog).findByTestId('model-picker-row')
    armFlyoutHover(row)
    fireEvent.mouseEnter(row)
    const card = await screen.findByTestId('model-picker-flyout', undefined, { timeout: 2000 })

    const label = await within(card).findByTestId('model-picker-detail-operator-name')
    expect(label.tagName).toBe('SPAN')
    expect(label.textContent).toBe(abbreviateAddress(op.ownerAddr))
  })

  it('flyout image-pricing section shows in-loop tools as SEPARATE Generate / Edit base→cap ranges (not a single max)', async () => {
    const op = makeOperator(1n, 'http://op.example')
    chainNodes.mockResolvedValue([op])
    nodeDetails.mockResolvedValue(
      aggregate([
        [
          'glm-5.2',
          {
            // Chat model offering BOTH in-loop tools; operator raised its caps
            // above 1024²/medium so each mode is a base→cap RANGE, kept separate
            // (the old "max" collapse hid the cheaper generate behind edit).
            // Token rates too: a node always advertises them, so the card has
            // both pricing views.
            inputUsdPer1m: 0.5,
            outputUsdPer1m: 1.5,
            imageToolBaseMicroUsdc: 80000, // gen base $0.08
            imageToolRateMicroUsdc: 160000, // gen cap  $0.16
            imageEditToolBaseMicroUsdc: 120000, // edit base $0.12
            imageEditToolRateMicroUsdc: 480000, // edit cap  $0.48
          },
        ],
      ]),
    )

    render(
      <Wrapper>
        <ModelPicker />
      </Wrapper>,
    )

    const dialog = await openDialog()
    const row = await within(dialog).findByTestId('model-picker-row')
    armFlyoutHover(row)
    fireEvent.mouseEnter(row)
    const card = await screen.findByTestId('model-picker-flyout', undefined, { timeout: 2000 })
    fireEvent.click(within(card).getByTestId('model-picker-detail-pricing-tab-image'))

    const pricing = within(card).getByTestId('model-picker-image-pricing')
    // No fee context mocked → operator-net (no gross-up). Each tool mode is its
    // own row spanning base→cap.
    const gen = within(pricing).getByTestId('model-picker-image-price-generate')
    expect(gen.textContent).toContain('$0.08')
    expect(gen.textContent).toContain('$0.16')
    expect(gen.textContent).toContain('–') // en-dash range
    const edit = within(pricing).getByTestId('model-picker-image-price-edit')
    expect(edit.textContent).toContain('$0.12')
    expect(edit.textContent).toContain('$0.48')
    // The scale-factor note is the home for the size/quality explanation.
    const note = within(card).getByTestId('model-picker-image-pricing-note').textContent
    expect(note).toContain('scales with size and quality')
  })

  // Regression: the desktop flyout REUSES <ModelDetail/> as you hover rows (no
  // per-model key), so its `activeTab` is sticky. An image-only model renders no
  // tab pill (images are its only pricing), so a stale 'tokens' tab left over
  // from a previously-hovered chat model used to gate BOTH tables off and the
  // card showed no pricing at all — until you happened to switch another model
  // to its Image tab first.
  it('flyout shows image pricing for an image-only model hovered AFTER a token model', async () => {
    const op = makeOperator(1n, 'http://op.example')
    chainNodes.mockResolvedValue([op])
    nodeDetails.mockResolvedValue(
      aggregate([
        // A plain chat model: token rates only, so the flyout opens on 'tokens'.
        ['a-chat-model', { inputUsdPer1m: 0.5, outputUsdPer1m: 1.5 }],
        // A dedicated image-route model: image output, no token rates at all.
        [
          'z-image-model',
          {
            outputModalities: ['image'],
            servesImageGen: true,
            imageRateMicroUsdc: 100000,
          },
        ],
      ]),
    )

    render(
      <Wrapper>
        <ModelPicker />
      </Wrapper>,
    )

    const dialog = await openDialog()
    const chatRow = await rowFor(dialog, 'a-chat-model')
    const imageRow = await rowFor(dialog, 'z-image-model')

    // Hover the chat model first — this mounts ModelDetail with activeTab='tokens'.
    armFlyoutHover(chatRow)
    fireEvent.mouseEnter(chatRow)
    const card = await screen.findByTestId('model-picker-flyout', undefined, { timeout: 2000 })
    expect(within(card).queryByTestId('model-picker-image-pricing')).toBeNull()

    // Now hover the image-only model. The flyout stays mounted, so activeTab is
    // still 'tokens'; the image pricing must render regardless.
    armFlyoutHover(imageRow)
    fireEvent.mouseEnter(imageRow)

    await waitFor(() => {
      expect(within(card).getByTestId('model-picker-image-pricing')).toBeTruthy()
    })
    const gen = within(card).getByTestId('model-picker-image-price-generate')
    expect(gen.textContent).toContain('$0.10')
    // ...and no token table, since the model has no token rates.
    expect(within(card).queryByTestId('model-picker-fee-table')).toBeNull()
  })

  it('at $0 USDC: orders free models first and disables the paid ones (details still open)', async () => {
    fakeUsdcBaseUnits = 0n // a free-trial / unfunded user
    const op = makeOperator(1n, 'http://op.example')
    chainNodes.mockResolvedValue([op])
    // model ids chosen so alphabetical order (a-paid before z-free) is the
    // OPPOSITE of affordable-first — proving the reordering, not just alpha.
    nodeDetails.mockResolvedValue(
      aggregate([
        ['a-paid-model', { inputUsdPer1m: 1, outputUsdPer1m: 5 }],
        ['z-free-model', { inputUsdPer1m: 0, outputUsdPer1m: 0 }],
      ]),
    )

    render(
      <Wrapper>
        <ModelPicker />
      </Wrapper>,
    )

    const dialog = await openDialog()
    const freeRow = await rowFor(dialog, 'z-free-model')
    const paidRow = await rowFor(dialog, 'a-paid-model')

    // The free model is pickable; the paid one is locked (a lock pill) but still
    // inspectable (it's rendered, just aria-disabled).
    expect(freeRow.getAttribute('aria-disabled')).toBeNull()
    expect(freeRow.dataset.unaffordable).toBeUndefined()
    expect(paidRow.getAttribute('aria-disabled')).toBe('true')
    expect(paidRow.dataset.unaffordable).toBe('true')
    expect(within(paidRow).getByTestId('model-picker-row-locked')).toBeTruthy()

    // Affordable-first: the free model sorts ahead of the paid one.
    const ids = within(dialog)
      .getAllByTestId('model-picker-row')
      .map((r) => (r as HTMLElement).dataset.modelId)
    expect(ids.indexOf('z-free-model')).toBeLessThan(ids.indexOf('a-paid-model'))
  })

  // The mirror of the above: hovering the image-only model FIRST initializes the
  // sticky tab to 'image', which must not then blank out a token-only model.
  it('flyout shows token pricing for a token model hovered AFTER an image-only model', async () => {
    const op = makeOperator(1n, 'http://op.example')
    chainNodes.mockResolvedValue([op])
    nodeDetails.mockResolvedValue(
      aggregate([
        [
          'a-image-model',
          { outputModalities: ['image'], servesImageGen: true, imageRateMicroUsdc: 100000 },
        ],
        ['z-chat-model', { inputUsdPer1m: 0.5, outputUsdPer1m: 1.5 }],
      ]),
    )

    render(
      <Wrapper>
        <ModelPicker />
      </Wrapper>,
    )

    const dialog = await openDialog()
    const imageRow = await rowFor(dialog, 'a-image-model')
    const chatRow = await rowFor(dialog, 'z-chat-model')

    armFlyoutHover(imageRow)
    fireEvent.mouseEnter(imageRow)
    const card = await screen.findByTestId('model-picker-flyout', undefined, { timeout: 2000 })
    expect(within(card).getByTestId('model-picker-image-pricing')).toBeTruthy()

    armFlyoutHover(chatRow)
    fireEvent.mouseEnter(chatRow)
    await waitFor(() => {
      expect(within(card).getByTestId('model-picker-fee-table')).toBeTruthy()
    })
    expect(within(card).queryByTestId('model-picker-image-pricing')).toBeNull()
  })

  // An image-output model's token rates are the node's structural zeros
  // (input_rate_usd_per_1m is not omitempty), so the row used to read
  // "$0.00 · $0.00 /1M" — a free TEXT price for a model that costs $0.055/image.
  it('picker row shows the per-image price for an image-output model, not $0.00 /1M', async () => {
    const op = makeOperator(1n, 'http://op.example')
    chainNodes.mockResolvedValue([op])
    nodeDetails.mockResolvedValue(
      aggregate([
        ['a-chat-model', { inputUsdPer1m: 0.55, outputUsdPer1m: 3.3 }],
        [
          'z-image-model',
          {
            outputModalities: ['image'],
            servesImageGen: true,
            inputUsdPer1m: 0, // exactly what the node advertises for an image model
            outputUsdPer1m: 0,
            imageRateMicroUsdc: 55000, // $0.055
          },
        ],
      ]),
    )

    render(
      <Wrapper>
        <ModelPicker />
      </Wrapper>,
    )

    const dialog = await openDialog()
    const imageRow = await rowFor(dialog, 'z-image-model')
    const rate = within(imageRow).getByTestId('model-picker-row-rate').textContent ?? ''
    expect(rate).toContain('$0.055')
    expect(rate).toContain('/ image')
    expect(rate).not.toContain('/1M')
    expect(rate).not.toContain('$0.00')

    // A chat model keeps its per-1M token cells.
    const chatRow = await rowFor(dialog, 'a-chat-model')
    const chatRate = within(chatRow).getByTestId('model-picker-row-rate').textContent ?? ''
    expect(chatRate).toContain('/1M')
    expect(chatRate).toContain('$0.55')
  })

  // A deliberately-free image route (serves_image_gen, rate 0) reads "free",
  // not "free / image" — the unit would imply a price.
  it('picker row shows "free" for a deliberately-free image route', async () => {
    const op = makeOperator(1n, 'http://op.example')
    chainNodes.mockResolvedValue([op])
    nodeDetails.mockResolvedValue(
      aggregate([
        [
          'free-image-model',
          { outputModalities: ['image'], servesImageGen: true, imageRateMicroUsdc: 0 },
        ],
      ]),
    )

    render(
      <Wrapper>
        <ModelPicker />
      </Wrapper>,
    )

    const dialog = await openDialog()
    const row = await rowFor(dialog, 'free-image-model')
    const rate = within(row).getByTestId('model-picker-row-rate').textContent ?? ''
    expect(rate.trim()).toBe('free')
  })

  // A truly-free chat model (both token rates 0, no minimum charge) reads as a
  // FREE badge, not a suspiciously precise "$0.00 · $0.00 /1M" price.
  it('picker row shows a FREE badge for a truly-free chat model', async () => {
    const op = makeOperator(1n, 'http://op.example')
    chainNodes.mockResolvedValue([op])
    nodeDetails.mockResolvedValue(
      aggregate([['free-chat-model', { inputUsdPer1m: 0, outputUsdPer1m: 0 }]]),
    )

    render(
      <Wrapper>
        <ModelPicker />
      </Wrapper>,
    )

    const dialog = await openDialog()
    const row = await rowFor(dialog, 'free-chat-model')
    const rate = within(row).getByTestId('model-picker-row-rate').textContent ?? ''
    expect(rate.trim().toLowerCase()).toBe('free')
    expect(rate).not.toContain('$0.00')
    expect(rate).not.toContain('/1M')
  })

  // A 0/0 model that still carries a per-request minimum charge isn't free — it
  // keeps its token cells so the floor isn't hidden behind a FREE badge.
  it('picker row keeps $0.00 cells for a 0/0 model with a minimum charge', async () => {
    const op = makeOperator(1n, 'http://op.example')
    chainNodes.mockResolvedValue([op])
    nodeDetails.mockResolvedValue(
      aggregate([
        ['floored-model', { inputUsdPer1m: 0, outputUsdPer1m: 0, minChargeMicroUsdc: 1000 }],
      ]),
    )

    render(
      <Wrapper>
        <ModelPicker />
      </Wrapper>,
    )

    const dialog = await openDialog()
    const row = await rowFor(dialog, 'floored-model')
    const rate = within(row).getByTestId('model-picker-row-rate').textContent ?? ''
    expect(rate).toContain('$0.00')
    expect(rate).toContain('/1M')
    expect(rate.toLowerCase()).not.toContain('free')
  })

  // The detail fee table is the drill-in disclosure; a truly-free model has
  // nothing to break down, so it shows the FREE state, not an all-$0 grid.
  it('flyout fee table shows a FREE state for a truly-free chat model', async () => {
    const op = makeOperator(1n, 'http://op.example')
    chainNodes.mockResolvedValue([op])
    nodeDetails.mockResolvedValue(
      aggregate([['free-chat-model', { inputUsdPer1m: 0, outputUsdPer1m: 0 }]]),
    )

    render(
      <Wrapper>
        <ModelPicker />
      </Wrapper>,
    )

    const dialog = await openDialog()
    const row = await rowFor(dialog, 'free-chat-model')
    armFlyoutHover(row)
    fireEvent.mouseEnter(row)
    const card = await screen.findByTestId('model-picker-flyout', undefined, { timeout: 2000 })

    const feeTable = await within(card).findByTestId('model-picker-fee-table')
    expect(feeTable.getAttribute('data-state')).toBe('free')
    expect(within(card).getByTestId('model-picker-fee-free')).toBeTruthy()
    // No all-$0 breakdown grid behind the badge.
    expect(within(card).queryByTestId('model-picker-fee-net-in')).toBeNull()
  })

  // The operator pager's index belongs to the model you were viewing. The desktop
  // flyout reuses <ModelDetail/> across hovers, so a stale index used to carry
  // over and show the NEXT model's operator #2 rather than the one serving it.
  it('flyout operator pager resets to the new model default when the hovered row changes', async () => {
    const op1 = makeOperator(1n, 'http://op1.example')
    const op2 = makeOperator(2n, 'http://op2.example')
    chainNodes.mockResolvedValue([op1, op2])
    // Both operators serve both models, so each row has a 2-entry pager.
    nodeDetails.mockResolvedValue(
      aggregate([
        ['a-chat-model', { inputUsdPer1m: 0.5, outputUsdPer1m: 1.5 }],
        ['z-chat-model', { inputUsdPer1m: 0.5, outputUsdPer1m: 1.5 }],
      ]),
    )

    render(
      <Wrapper>
        <ModelPicker />
      </Wrapper>,
    )

    const dialog = await openDialog()
    const rowA = await rowFor(dialog, 'a-chat-model')
    armFlyoutHover(rowA)
    fireEvent.mouseEnter(rowA)
    const card = await screen.findByTestId('model-picker-flyout', undefined, { timeout: 2000 })

    // Page A over to operator 2, then note A's default so we can assert B resets.
    pageFlyoutTo(card, '2')
    expect(within(card).getByTestId('model-picker-detail-operator').dataset.operatorId).toBe('2')

    const rowB = await rowFor(dialog, 'z-chat-model')
    armFlyoutHover(rowB)
    fireEvent.mouseEnter(rowB)

    // B must show ITS default operator, not the index left over from A.
    await waitFor(() => {
      expect(within(card).getByTestId('model-picker-detail-operator').dataset.operatorId).toBe('1')
    })
  })

  it('flyout image-pricing section shows a SINGLE price (no range) for a tool at the default 1024²/medium ceiling', async () => {
    const op = makeOperator(1n, 'http://op.example')
    chainNodes.mockResolvedValue([op])
    nodeDetails.mockResolvedValue(
      aggregate([
        [
          'glm-5.2',
          {
            // Default ceiling: base == cap → a clean single price, no "up to".
            inputUsdPer1m: 0.5,
            outputUsdPer1m: 1.5,
            imageToolBaseMicroUsdc: 80000,
            imageToolRateMicroUsdc: 80000,
          },
        ],
      ]),
    )

    render(
      <Wrapper>
        <ModelPicker />
      </Wrapper>,
    )

    const dialog = await openDialog()
    const row = await within(dialog).findByTestId('model-picker-row')
    armFlyoutHover(row)
    fireEvent.mouseEnter(row)
    const card = await screen.findByTestId('model-picker-flyout', undefined, { timeout: 2000 })
    fireEvent.click(within(card).getByTestId('model-picker-detail-pricing-tab-image'))

    const gen = within(card).getByTestId('model-picker-image-price-generate')
    expect(gen.textContent).toContain('$0.08')
    expect(gen.textContent).not.toContain('–') // no range
    expect(gen.textContent).not.toContain('up to')
    expect(within(card).getByTestId('model-picker-image-pricing-note').textContent).toContain(
      'scales with size and quality',
    )
  })

  it('flyout image-pricing section shows a dedicated-route base and reads a served-but-free route as "free"', async () => {
    const op = makeOperator(1n, 'http://op.example')
    chainNodes.mockResolvedValue([op])
    nodeDetails.mockResolvedValue(
      aggregate([
        [
          'flux',
          {
            outputModalities: ['image'],
            imageRateMicroUsdc: 80000, // dedicated gen base = $0.08 / 1024²-std
            servesImageGen: true,
            servesImageEdit: true, // edit served but free (0 rate, dropped on wire)
          },
        ],
      ]),
    )

    render(
      <Wrapper>
        <ModelPicker />
      </Wrapper>,
    )

    const dialog = await openDialog()
    const row = await within(dialog).findByTestId('model-picker-row')
    armFlyoutHover(row)
    fireEvent.mouseEnter(row)
    const card = await screen.findByTestId('model-picker-flyout', undefined, { timeout: 2000 })

    const pricing = within(card).getByTestId('model-picker-image-pricing')
    const gen = within(pricing).getByTestId('model-picker-image-price-generate')
    expect(gen.textContent).toContain('$0.08')
    expect(gen.textContent).not.toContain('–') // dedicated route: caller picks size, no range
    expect(within(pricing).getByTestId('model-picker-image-price-edit').textContent).toContain(
      'free',
    )
    expect(within(card).getByTestId('model-picker-image-pricing-note').textContent).toContain(
      'scales with size and quality',
    )
  })

  it('flyout shows image pricing ONLY (no Tokens/Image tabs) for a dedicated image-output model, even when it declares a nominal token rate', async () => {
    // Image-generation models bill per generation; the catalog may still carry a
    // (often $0) per-token rate that would be misleading to surface — so an
    // image-OUTPUT model suppresses the Tokens tab and shows image pricing only.
    const op = makeOperator(1n, 'http://op.example')
    chainNodes.mockResolvedValue([op])
    nodeDetails.mockResolvedValue(
      aggregate([
        [
          'zimage',
          {
            outputModalities: ['image'],
            inputUsdPer1m: 0, // nominal token rate present on the wire…
            outputUsdPer1m: 0.28,
            imageRateMicroUsdc: 55000, // …but the real price is per image: $0.055
            servesImageGen: true,
          },
        ],
      ]),
    )

    render(
      <Wrapper>
        <ModelPicker />
      </Wrapper>,
    )
    const dialog = await openDialog()
    const row = await within(dialog).findByTestId('model-picker-row')
    armFlyoutHover(row)
    fireEvent.mouseEnter(row)
    const card = await screen.findByTestId('model-picker-flyout', undefined, { timeout: 2000 })

    // No pricing tabs, no fee table — just the per-image price.
    expect(within(card).queryByTestId('model-picker-detail-pricing-tab-tokens')).toBeNull()
    expect(within(card).queryByTestId('model-picker-detail-pricing-tab-image')).toBeNull()
    expect(within(card).queryByTestId('model-picker-fee-table')).toBeNull()
    expect(within(card).getByTestId('model-picker-image-price-generate').textContent).toContain(
      '$0.055',
    )
  })

  it('flyout opens only after the 100ms hover-intent delay and a pass-through hover never opens it', async () => {
    chainNodes.mockResolvedValue([makeOperator(1n, 'http://op.example')])
    nodeDetails.mockResolvedValue(
      aggregate([['glm-4.6', { inputUsdPer1m: 1.5, outputUsdPer1m: 6.0 }]]),
    )

    render(
      <Wrapper>
        <ModelPicker />
      </Wrapper>,
    )
    const dialog = await openDialog()
    const row = await within(dialog).findByTestId('model-picker-row')

    vi.useFakeTimers()
    try {
      armFlyoutHover(row)
      fireEvent.mouseEnter(row)
      act(() => {
        vi.advanceTimersByTime(99)
      })
      expect(screen.queryByTestId('model-picker-flyout')).toBeNull()
      act(() => {
        vi.advanceTimersByTime(1)
      })
      expect(screen.getByTestId('model-picker-flyout')).toBeTruthy()

      // Leaving the row arms the hover safe-triangle, not a flat close grace:
      // with no further pointer movement (jsdom dispatches none) the card holds
      // open until the ~400ms stall timer trips — a continuous diagonal toward
      // the card would refresh that timer and never close.
      fireEvent.mouseLeave(row)
      expect(screen.getByTestId('model-picker-flyout')).toBeTruthy()
      act(() => {
        vi.advanceTimersByTime(140)
      })
      expect(screen.getByTestId('model-picker-flyout')).toBeTruthy()
      act(() => {
        vi.advanceTimersByTime(400)
      })
      expect(screen.queryByTestId('model-picker-flyout')).toBeNull()

      // A pass-through (enter + leave before the deadline) cancels the
      // pending timer — the flyout never strobes open.
      armFlyoutHover(row)
      fireEvent.mouseEnter(row)
      act(() => {
        vi.advanceTimersByTime(50)
      })
      fireEvent.mouseLeave(row)
      act(() => {
        vi.advanceTimersByTime(500)
      })
      expect(screen.queryByTestId('model-picker-flyout')).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })

  it('movement gate: stationary cursor and sub-threshold jitter never flyout; crossing the distance threshold arms it', async () => {
    chainNodes.mockResolvedValue([makeOperator(1n, 'http://op.example')])
    nodeDetails.mockResolvedValue(
      aggregate([['glm-4.6', { inputUsdPer1m: 1.5, outputUsdPer1m: 6.0 }]]),
    )

    render(
      <Wrapper>
        <ModelPicker />
      </Wrapper>,
    )
    const dialog = await openDialog()
    const row = await within(dialog).findByTestId('model-picker-row')

    vi.useFakeTimers()
    try {
      // The dialog mounted under the cursor: the row fires mouseenter
      // with no preceding movement. No flyout, no matter how long the
      // cursor sits there.
      fireEvent.mouseEnter(row)
      act(() => {
        vi.advanceTimersByTime(1000)
      })
      expect(screen.queryByTestId('model-picker-flyout')).toBeNull()

      // Sub-threshold jitter (origin at 10,10 then 4px of travel —
      // under the 6px threshold) still doesn't count as intent.
      fireEvent.mouseMove(row, { clientX: 10, clientY: 10 })
      fireEvent.mouseMove(row, { clientX: 14, clientY: 10 })
      act(() => {
        vi.advanceTimersByTime(1000)
      })
      expect(screen.queryByTestId('model-picker-flyout')).toBeNull()

      // Crossing the threshold (10px from the recorded origin — within
      // the same row, no re-enter required) arms the gate; the same
      // event starts the row's intent timer.
      fireEvent.mouseMove(row, { clientX: 20, clientY: 10 })
      act(() => {
        vi.advanceTimersByTime(100)
      })
      expect(screen.getByTestId('model-picker-flyout')).toBeTruthy()
    } finally {
      vi.useRealTimers()
    }
  })

  it('flyout is hoverable: entering the card within the close grace keeps it open so its controls are clickable', async () => {
    chainNodes.mockResolvedValue([makeOperator(1n, 'http://op.example')])
    nodeDetails.mockResolvedValue(
      aggregate([['glm-4.6', { inputUsdPer1m: 1.5, outputUsdPer1m: 6.0 }]]),
    )

    render(
      <Wrapper>
        <ModelPicker />
      </Wrapper>,
    )
    const dialog = await openDialog()
    const row = await within(dialog).findByTestId('model-picker-row')

    vi.useFakeTimers()
    try {
      armFlyoutHover(row)
      fireEvent.mouseEnter(row)
      act(() => {
        vi.advanceTimersByTime(100)
      })
      const card = screen.getByTestId('model-picker-flyout')

      // Pointer crosses the gutter: leaves the row, enters the card
      // before the grace expires → the card stays open indefinitely.
      fireEvent.mouseLeave(row)
      act(() => {
        vi.advanceTimersByTime(80)
      })
      fireEvent.mouseEnter(card)
      act(() => {
        vi.advanceTimersByTime(1000)
      })
      expect(screen.getByTestId('model-picker-flyout')).toBeTruthy()

      // Its controls are reachable — the favorite star toggles while
      // the card is hovered.
      const star = within(card).getByTestId('model-picker-row-favorite-toggle')
      fireEvent.click(star)
      expect(star.dataset.favorited).toBe('true')
      expect(fakeSession.setSelectedModel).not.toHaveBeenCalled()

      // Leaving the card closes it after the same grace.
      fireEvent.mouseLeave(card)
      act(() => {
        vi.advanceTimersByTime(140)
      })
      expect(screen.queryByTestId('model-picker-flyout')).toBeNull()
    } finally {
      vi.useRealTimers()
      window.localStorage.removeItem(FAVORITES_STORAGE_KEY)
    }
  })

  it('keyboard ↑/↓ move the focus index through Auto + rows, drive the flyout, and Enter commits', async () => {
    chainNodes.mockResolvedValue([makeOperator(1n, 'http://op.example')])
    nodeDetails.mockResolvedValue(
      aggregate([
        ['glm-4.6', { inputUsdPer1m: 1.5, outputUsdPer1m: 6.0 }],
        ['gpt-5', { inputUsdPer1m: 2.0, outputUsdPer1m: 8.0 }],
      ]),
    )

    render(
      <Wrapper>
        <ModelPicker />
      </Wrapper>,
    )
    await openDialog()
    await screen.findAllByTestId('model-picker-row')
    const search = screen.getByTestId('model-picker-search') as HTMLInputElement

    // First ↓ lands on Auto (position 0 of the flat order). No flyout
    // for Auto — it's a posture, not a model.
    fireEvent.keyDown(search, { key: 'ArrowDown' })
    const autoRow = screen.getByTestId('model-picker-auto-row')
    expect(autoRow.dataset.kbd).toBe('true')
    expect(search.getAttribute('aria-activedescendant')).toBe(autoRow.id)
    expect(screen.queryByTestId('model-picker-flyout')).toBeNull()

    // Second ↓ lands on the first model row and opens its flyout
    // immediately (keyboard has no intent delay).
    fireEvent.keyDown(search, { key: 'ArrowDown' })
    const rows = screen.getAllByTestId('model-picker-row')
    expect(rows[0].dataset.kbd).toBe('true')
    expect(search.getAttribute('aria-activedescendant')).toBe(rows[0].id)
    expect(screen.getByTestId('model-picker-flyout')).toBeTruthy()

    // ↑ returns to Auto.
    fireEvent.keyDown(search, { key: 'ArrowUp' })
    expect(screen.getByTestId('model-picker-auto-row').dataset.kbd).toBe('true')

    // ↓ ↓ then Enter commits the second row's default pair.
    fireEvent.keyDown(search, { key: 'ArrowDown' })
    fireEvent.keyDown(search, { key: 'ArrowDown' })
    await act(async () => {
      fireEvent.keyDown(search, { key: 'Enter' })
    })
    expect(fakeSession.setSelectedModel).toHaveBeenCalledWith({
      operatorId: 1n,
      modelId: 'gpt-5',
      autoMode: false,
      requireTee: false,
    })
    await waitFor(() => expect(screen.queryByTestId('model-picker-dialog')).toBeNull())
  })

  it('Enter commits the top filtered result without ↑/↓ navigation (type + Enter is one gesture); no-op when nothing matches', async () => {
    chainNodes.mockResolvedValue([makeOperator(1n, 'http://op.example')])
    nodeDetails.mockResolvedValue(
      aggregate([
        ['glm-4.6', { inputUsdPer1m: 1.5, outputUsdPer1m: 6.0 }],
        ['gpt-5', { inputUsdPer1m: 2.0, outputUsdPer1m: 8.0 }],
      ]),
    )

    render(
      <Wrapper>
        <ModelPicker />
      </Wrapper>,
    )
    await openDialog()
    await screen.findAllByTestId('model-picker-row')
    const search = screen.getByTestId('model-picker-search') as HTMLInputElement

    // Empty result set: Enter is a safe no-op (guards flat[0] === undefined).
    fireEvent.change(search, { target: { value: 'zzznope' } })
    expect(screen.queryAllByTestId('model-picker-row')).toHaveLength(0)
    fireEvent.keyDown(search, { key: 'Enter' })
    expect(fakeSession.setSelectedModel).not.toHaveBeenCalled()

    // 'g' matches both models; glm-4.6 is the top row. Enter — with no
    // arrow navigation, so kbdIndex is null — commits that first choice.
    fireEvent.change(search, { target: { value: 'g' } })
    const rows = screen.getAllByTestId('model-picker-row')
    expect(rows).toHaveLength(2)
    expect(rows[0].dataset.modelId).toBe('glm-4.6')
    await act(async () => {
      fireEvent.keyDown(search, { key: 'Enter' })
    })
    expect(fakeSession.setSelectedModel).toHaveBeenCalledWith({
      operatorId: 1n,
      modelId: 'glm-4.6',
      autoMode: false,
      requireTee: false,
    })
    await waitFor(() => expect(screen.queryByTestId('model-picker-dialog')).toBeNull())
  })

  it('flyout edge policy: right by default (jsdom zero-rects), left when only the left has room, viewport-pinned overlap when neither side fits', async () => {
    chainNodes.mockResolvedValue([makeOperator(1n, 'http://op.example')])
    nodeDetails.mockResolvedValue(
      aggregate([['glm-4.6', { inputUsdPer1m: 1.5, outputUsdPer1m: 6.0 }]]),
    )

    render(
      <Wrapper>
        <ModelPicker />
      </Wrapper>,
    )
    const dialog = await openDialog()
    const row = await within(dialog).findByTestId('model-picker-row')

    // jsdom zero-rects → the hook keeps the default right side.
    armFlyoutHover(row)
    fireEvent.mouseEnter(row)
    let card = await screen.findByTestId('model-picker-flyout', undefined, { timeout: 2000 })
    expect(card.dataset.side).toBe('right')
    fireEvent.mouseLeave(row)
    await waitFor(() => expect(screen.queryByTestId('model-picker-flyout')).toBeNull())

    // Mock layout: viewport 1000px wide. Dialog at left=400/right=880 →
    // no room right (880+334 > 992), room left (400−334 ≥ 8) → left.
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1000 })
    const rect = (left: number, right: number) =>
      ({
        left,
        right,
        top: 0,
        bottom: 600,
        width: right - left,
        height: 600,
        x: left,
        y: 0,
        toJSON: () => ({}),
      }) as DOMRect
    const rectSpy = vi
      .spyOn(Element.prototype, 'getBoundingClientRect')
      .mockReturnValue(rect(400, 880))

    armFlyoutHover(row)
    fireEvent.mouseEnter(row)
    card = await screen.findByTestId('model-picker-flyout', undefined, { timeout: 2000 })
    await waitFor(() => expect(card.dataset.side).toBe('left'))

    // Dialog centered at 260..740 → no room either side (740+334 > 992,
    // 260−334 < 8) → overlap, pinned to the viewport's right edge in
    // dialog-local coordinates: 1000 − 16 − 320 − 260 = 404px.
    rectSpy.mockReturnValue(rect(260, 740))
    await act(async () => {
      window.dispatchEvent(new Event('resize'))
    })
    await waitFor(() => expect(card.dataset.side).toBe('overlap'))
    expect(card.style.left).toBe('404px')

    rectSpy.mockRestore()
  })

  // `data-inspected` is the row-lit state, and its guard is deliberately NOT
  // "this is the inspected id": that lags the pointer and double-lights rows
  // while scanning the list. So the negative direction is the whole point — a
  // merely hovered or merely keyboard-focused row must stay unlit, and only the
  // pointer reaching the card (or a tap, which has no pointer to report) lights
  // it. Asserted here because the positive direction alone is satisfied by the
  // collapsed guard.
  it('lights the row only once the pointer is on the card, never on hover or arrow-key alone', async () => {
    chainNodes.mockResolvedValue([makeOperator(1n, 'http://op.example')])
    nodeDetails.mockResolvedValue(
      aggregate([
        ['glm-4.6', { inputUsdPer1m: 1.5, outputUsdPer1m: 6.0 }],
        ['gpt-5', { inputUsdPer1m: 2.0, outputUsdPer1m: 8.0 }],
      ]),
    )

    render(
      <Wrapper>
        <ModelPicker />
      </Wrapper>,
    )
    const dialog = await openDialog()
    const row = await rowFor(dialog, 'glm-4.6')

    // Hovering opens the card for this row — and leaves it unlit, because the
    // pointer is still down in the list.
    armFlyoutHover(row)
    fireEvent.mouseEnter(row)
    const card = await screen.findByTestId('model-picker-flyout', undefined, { timeout: 2000 })
    expect(row.dataset.inspected).toBeUndefined()

    // Moving onto the card is what lights it.
    fireEvent.mouseEnter(card)
    await waitFor(() => expect(row.dataset.inspected).toBe('true'))
    fireEvent.mouseLeave(card)

    // The keyboard cursor opens a card too, and also does not light its row.
    const search = within(dialog).getByTestId('model-picker-search')
    fireEvent.keyDown(search, { key: 'ArrowDown' })
    fireEvent.keyDown(search, { key: 'ArrowDown' })
    const kbdRow = await waitFor(() => {
      const hit = within(dialog)
        .getAllByTestId('model-picker-row')
        .find((r) => r.dataset.kbd === 'true')
      if (!hit) throw new Error('no keyboard-focused row')
      return hit
    })
    expect(kbdRow.dataset.inspected).toBeUndefined()
  })

  it('flyout renders capability chips, spec grid, and the fee table for the inspected row', async () => {
    fakeProtocolFeeBps = 1000
    chainNodes.mockResolvedValue([makeOperator(1n, 'http://op.example')])
    nodeDetails.mockResolvedValue(
      aggregate([
        [
          'glm-4.6',
          {
            inputModalities: ['text', 'image'],
            inputUsdPer1m: 1.5,
            outputUsdPer1m: 6.0,
            contextWindow: 128000,
            maxOutputTokens: 16384,
            reasoning: { supported: true },
            toolUse: true,
            tags: ['uncensored'],
          },
        ],
      ]),
    )

    render(
      <Wrapper>
        <ModelPicker />
      </Wrapper>,
    )
    const dialog = await openDialog()
    const row = await within(dialog).findByTestId('model-picker-row')
    armFlyoutHover(row)
    fireEvent.mouseEnter(row)
    const card = await screen.findByTestId('model-picker-flyout', undefined, { timeout: 2000 })

    // Chips, in derivation order.
    const chips = within(card).getAllByTestId('model-picker-detail-chip')
    expect(chips.map((c) => c.dataset.chip)).toEqual(['vision', 'reasoning', 'tools', 'uncensored'])

    // Spec grid.
    expect(within(card).getByTestId('model-picker-detail-spec-context').textContent).toBe('128,000')
    expect(within(card).getByTestId('model-picker-detail-spec-max-output').textContent).toBe(
      '16,384',
    )
    expect(within(card).getByTestId('model-picker-detail-spec-operators').textContent).toBe('1')

    // Fee table: operator base, protocol fee, payer-net — the sole home
    // of the split now that the row tooltip is retired.
    const feeTable = within(card).getByTestId('model-picker-fee-table')
    expect(feeTable.textContent).toContain('Operator')
    expect(feeTable.textContent).toContain('Protocol +10%')
    expect(feeTable.textContent).toContain('$1.50')
    expect(feeTable.textContent).toContain('+$0.15')
    expect(within(feeTable).getByTestId('model-picker-fee-net-in').textContent).toBe('$1.65')
    expect(within(feeTable).getByTestId('model-picker-fee-net-out').textContent).toBe('$6.60')
  })

  it('search input filters rows by case-insensitive substring match against modelId', async () => {
    const op = makeOperator(1n, 'http://op.example')
    chainNodes.mockResolvedValue([op])
    nodeDetails.mockResolvedValue(
      aggregate([
        ['glm-4.6', { inputUsdPer1m: 1.5, outputUsdPer1m: 6.0 }],
        ['gpt-5', { inputUsdPer1m: 2.0, outputUsdPer1m: 8.0 }],
        ['kimi-k2', { inputUsdPer1m: 1.0, outputUsdPer1m: 4.0 }],
      ]),
    )

    render(
      <Wrapper>
        <ModelPicker />
      </Wrapper>,
    )
    await openDialog()

    // All three rows render with no search.
    expect(await screen.findAllByTestId('model-picker-row')).toHaveLength(3)

    const search = screen.getByTestId('model-picker-search') as HTMLInputElement
    fireEvent.change(search, { target: { value: 'GLM' } })

    const rows = screen.getAllByTestId('model-picker-row')
    expect(rows).toHaveLength(1)
    expect(rows[0].dataset.modelId).toBe('glm-4.6')

    // Search that matches nothing renders the no-matches copy.
    fireEvent.change(search, { target: { value: 'zzznope' } })
    expect(screen.queryAllByTestId('model-picker-row')).toHaveLength(0)
    expect(screen.getByTestId('model-picker-no-matches')).toBeTruthy()
  })

  it('clears the search filter after a pick so the next open starts unfiltered', async () => {
    const op = makeOperator(1n, 'http://op.example')
    chainNodes.mockResolvedValue([op])
    nodeDetails.mockResolvedValue(
      aggregate([
        ['glm-4.6', { inputUsdPer1m: 1.5, outputUsdPer1m: 6.0 }],
        ['gpt-5', { inputUsdPer1m: 2.0, outputUsdPer1m: 8.0 }],
        ['kimi-k2', { inputUsdPer1m: 1.0, outputUsdPer1m: 4.0 }],
      ]),
    )

    render(
      <Wrapper>
        <ModelPicker />
      </Wrapper>,
    )
    await openDialog()

    const search = screen.getByTestId('model-picker-search') as HTMLInputElement
    fireEvent.change(search, { target: { value: 'GLM' } })
    const rows = await screen.findAllByTestId('model-picker-row')
    expect(rows).toHaveLength(1)

    // Committing a pick closes the dialog programmatically — the path
    // that bypasses Radix's onOpenChange.
    await act(async () => {
      fireEvent.click(rows[0])
    })
    await waitFor(() => expect(screen.queryByTestId('model-picker-dialog')).toBeNull())

    // Reopening must present the full, unfiltered catalog with an empty
    // search box rather than the stale 'GLM' narrowing.
    await openDialog()
    const reopened = screen.getByTestId('model-picker-search') as HTMLInputElement
    expect(reopened.value).toBe('')
    expect(await screen.findAllByTestId('model-picker-row')).toHaveLength(3)
  })

  it('renders the empty-state copy when the chain returns zero operators', async () => {
    chainNodes.mockResolvedValue([])

    render(
      <Wrapper>
        <ModelPicker />
      </Wrapper>,
    )
    // The trigger tells the truth on an empty catalog — not the misleading
    // "Pick a model" (there is nothing to pick). Poll past the "Loading…" tick.
    await waitFor(() =>
      expect(screen.getByTestId('model-picker-current').textContent).toBe('No models available'),
    )
    await openDialog()
    expect((await screen.findByTestId('model-picker-empty')).textContent).toMatch(
      /No operators are currently registered/,
    )
    // Auto has nothing to route to on an empty catalog, so it is hidden.
    expect(screen.queryByTestId('model-picker-auto-row')).toBeNull()
  })

  it('shows loading, not the empty copy, while a registered node is still being probed', async () => {
    chainNodes.mockResolvedValue([makeOperator(1n, 'http://op.example')])
    type Details = ReturnType<typeof aggregate>
    let answer!: (v: Details) => void
    nodeDetails.mockReturnValue(new Promise<Details>((r) => (answer = r)))

    render(
      <Wrapper>
        <ModelPicker />
      </Wrapper>,
    )
    await openDialog()
    // Boot has settled on the chain read; the node's probe hasn't answered.
    await waitFor(() => expect(nodeDetails).toHaveBeenCalled())
    expect(screen.getByTestId('model-picker-loading')).toBeTruthy()
    expect(screen.queryByTestId('model-picker-empty')).toBeNull()

    await act(async () => {
      answer(aggregate([['m-x', {}]]))
    })
    expect(await screen.findAllByTestId('model-picker-row')).toHaveLength(1)
    expect(screen.queryByTestId('model-picker-loading')).toBeNull()
  })

  it('renders the stale banner inside the dialog when one is supplied', async () => {
    chainNodes.mockResolvedValue([makeOperator(1n, 'http://op.example')])
    nodeDetails.mockResolvedValue(aggregate([['m-x', {}]]))

    render(
      <Wrapper>
        <ModelPicker staleBanner="Your previous selection (model m-old) is no longer available. Pick another." />
      </Wrapper>,
    )
    await openDialog()
    const banner = await screen.findByTestId('model-picker-stale-banner')
    expect(banner.textContent).toMatch(/no longer available/)
  })

  it('shows a "loading more models…" indicator while at least one per-operator probe is still in flight', async () => {
    const op1 = makeOperator(1n, 'http://op1.example')
    const op2 = makeOperator(2n, 'http://op2.example')
    chainNodes.mockResolvedValue([op1, op2])
    let resolveOp2: (a: NodeDetails) => void = () => {}
    nodeDetails.mockImplementation(async (url: string) => {
      if (url === 'http://op1.example') {
        return aggregate([['m-fast', { inputUsdPer1m: 1.0, outputUsdPer1m: 2.0 }]])
      }
      // op2's probe never resolves during the test — proxies a slow
      // remote node still in flight.
      return new Promise<NodeDetails>((res) => {
        resolveOp2 = res
      })
    })

    render(
      <Wrapper>
        <ModelPicker />
      </Wrapper>,
    )
    await openDialog()

    // First operator's row renders; the second is still probing.
    await screen.findByTestId('model-picker-row')
    const indicator = await screen.findByTestId('model-picker-probing-more')
    expect(indicator.textContent).toMatch(/Loading more models/)

    // Once the second probe lands the indicator disappears.
    await act(async () => {
      resolveOp2(aggregate([['m-slow', { inputUsdPer1m: 3.0, outputUsdPer1m: 4.0 }]]))
    })
    await waitFor(() => expect(screen.queryByTestId('model-picker-probing-more')).toBeNull())
    expect(screen.getAllByTestId('model-picker-row')).toHaveLength(2)
  })

  it('imperative ref opens the dialog', async () => {
    chainNodes.mockResolvedValue([makeOperator(1n, 'http://op.example')])
    nodeDetails.mockResolvedValue(aggregate([['m-x', {}]]))

    function Harness() {
      const ref = React.useRef<{
        open(): void
        isOpen(): boolean
      } | null>(null)
      return (
        <div>
          <ModelPicker ref={ref} />
          <button data-testid="harness-open" onClick={() => ref.current?.open()}>
            open
          </button>
        </div>
      )
    }

    render(
      <Wrapper>
        <Harness />
      </Wrapper>,
    )
    const openButton = await screen.findByTestId('harness-open')
    expect(screen.queryByTestId('model-picker-dialog')).toBeNull()
    await act(async () => {
      fireEvent.click(openButton)
    })
    await screen.findByTestId('model-picker-dialog')
  })
})

describe('<ModelPicker> opens scrolled to the selection', () => {
  let restoreLayout: () => void

  beforeEach(() => {
    chainNodes.mockReset()
    nodeDetails.mockReset()
    chainNodes.mockResolvedValue([makeOperator(1n, 'http://op.example')])
    nodeDetails.mockResolvedValue(manyModels())
    fakeSession = {
      warmRecord: { selectedOperatorId: 1n, selectedModelId: 'm-30' },
      setSelectedModel: vi.fn(),
    }
    // Installed before render so the reveal's layout effect sees real numbers on
    // its very first run.
    restoreLayout = stubPickerLayout()
  })

  afterEach(() => {
    restoreLayout()
    cleanup()
    vi.restoreAllMocks()
  })

  async function openToList() {
    render(
      <Wrapper>
        <ModelPicker />
      </Wrapper>,
    )
    const dialog = await openDialog()
    const list = await within(dialog).findByTestId('model-picker-list')
    return { dialog, list }
  }

  it('centers the selected row — without lighting the keyboard cursor or opening the flyout', async () => {
    const { list } = await openToList()
    await within(list).findAllByTestId('model-picker-row')

    await waitFor(() => expect(list.scrollTop).toBe(REVEAL_EXPECTED_TOP))
    // Scrolling is all it does: the keyboard cursor stays unset (nothing is
    // "focused" yet) and the detail flyout stays shut.
    expect(list.querySelector('[data-kbd="true"]')).toBeNull()
    expect(screen.queryByTestId('model-picker-flyout')).toBeNull()
  })

  it('leaves the list at the top when the selection is already visible near it', async () => {
    fakeSession.warmRecord = { selectedOperatorId: 1n, selectedModelId: 'm-01' }
    const { list } = await openToList()
    await within(list).findAllByTestId('model-picker-row')

    expect(list.scrollTop).toBe(0)
  })

  it('never scrolls in auto-mode posture — the Auto row is pinned at the top', async () => {
    // The preserved manual-override pair still names a far-down model; it must
    // not drag the list away from Auto.
    fakeSession.warmRecord = { selectedOperatorId: 1n, selectedModelId: 'm-30', autoMode: true }
    const { list } = await openToList()
    await within(list).findAllByTestId('model-picker-row')

    expect(list.scrollTop).toBe(0)
  })

  it('reveals a catalog that resolves AFTER the picker is already open', async () => {
    let resolveDetails!: (value: NodeDetails) => void
    nodeDetails.mockReturnValue(
      new Promise<NodeDetails>((r) => {
        resolveDetails = r
      }),
    )

    const { list } = await openToList()
    expect(within(list).queryAllByTestId('model-picker-row')).toHaveLength(0)
    expect(list.scrollTop).toBe(0)

    await act(async () => {
      resolveDetails(manyModels())
    })
    await within(list).findAllByTestId('model-picker-row')
    await waitFor(() => expect(list.scrollTop).toBe(REVEAL_EXPECTED_TOP))
  })

  it('finds the row when the commit named a merged row by a non-default spelling', async () => {
    const op1 = makeOperator(1n, 'http://op1.example')
    const op2 = makeOperator(2n, 'http://op2.example')
    chainNodes.mockResolvedValue([op1, op2])
    const digest = 'd'.repeat(64)
    nodeDetails.mockImplementation(async (url: string) => {
      if (url === 'http://op1.example') {
        const models = manyModels()
        models.models.set('m-30', { ...models.models.get('m-30')!, weightsDigest: digest })
        return models
      }
      // Same weights under a different wire id → merges into op1's row, which
      // keeps `m-30` as its representative id.
      return aggregate([
        ['vendor/m-30', { inputUsdPer1m: 99, outputUsdPer1m: 99, weightsDigest: digest }],
      ])
    })
    // The commit names op2's spelling — a `rowEls[selectedModelId]` lookup would
    // miss it entirely.
    fakeSession.warmRecord = { selectedOperatorId: 2n, selectedModelId: 'vendor/m-30' }

    const { list } = await openToList()
    await within(list).findAllByTestId('model-picker-row')

    await waitFor(() => expect(list.scrollTop).toBe(REVEAL_EXPECTED_TOP))
  })

  it('does not yank the list back after the user has scrolled it themselves', async () => {
    const op1 = makeOperator(1n, 'http://op1.example')
    const op2 = makeOperator(2n, 'http://op2.example')
    chainNodes.mockResolvedValue([op1, op2])
    let resolveSecond!: (value: NodeDetails) => void
    nodeDetails.mockImplementation(async (url: string) => {
      if (url === 'http://op1.example') return manyModels()
      return new Promise<NodeDetails>((r) => {
        resolveSecond = r
      })
    })

    const { list } = await openToList()
    await within(list).findAllByTestId('model-picker-row')
    await waitFor(() => expect(list.scrollTop).toBe(REVEAL_EXPECTED_TOP))

    // The user scrolls back up, then the second operator's probe lands and
    // reshapes the list. Their scroll position wins.
    list.scrollTop = 0
    await act(async () => {
      resolveSecond(aggregate([['z-extra', { inputUsdPer1m: 500, outputUsdPer1m: 900 }]]))
    })
    await waitFor(() =>
      expect(within(list).getAllByTestId('model-picker-row')).toHaveLength(REVEAL_MODEL_COUNT + 1),
    )
    expect(list.scrollTop).toBe(0)
  })

  it('stays put while a search is active, and reveals again once it is cleared', async () => {
    let resolveDetails!: (value: NodeDetails) => void
    nodeDetails.mockReturnValue(
      new Promise<NodeDetails>((r) => {
        resolveDetails = r
      }),
    )

    const { dialog, list } = await openToList()
    // Narrow BEFORE the rows land: under a search, Enter commits the top result,
    // so scrolling to a selection buried at match #30 would fight that gesture.
    const search = within(dialog).getByTestId('model-picker-search') as HTMLInputElement
    fireEvent.change(search, { target: { value: 'm-' } })
    await act(async () => {
      resolveDetails(manyModels())
    })
    await within(list).findAllByTestId('model-picker-row')
    expect(list.scrollTop).toBe(0)

    // Clearing the search re-arms the reveal — the default view is where "show
    // me my model" belongs.
    fireEvent.change(search, { target: { value: '' } })
    await waitFor(() => expect(list.scrollTop).toBe(REVEAL_EXPECTED_TOP))
  })

  it('resumes ↑/↓ at the selected row instead of jumping back to the top', async () => {
    const { dialog, list } = await openToList()
    const rows = await within(list).findAllByTestId('model-picker-row')
    const search = within(dialog).getByTestId('model-picker-search') as HTMLInputElement

    // First ↓ lands ON the selection (not the Auto row at flat position 0).
    fireEvent.keyDown(search, { key: 'ArrowDown' })
    expect(rows[30].dataset.kbd).toBe('true')
    // Second ↓ steps off it as usual.
    fireEvent.keyDown(search, { key: 'ArrowDown' })
    expect(within(list).getAllByTestId('model-picker-row')[31].dataset.kbd).toBe('true')
  })

  it('first ↑ also lands on the selected row', async () => {
    const { dialog, list } = await openToList()
    const rows = await within(list).findAllByTestId('model-picker-row')
    const search = within(dialog).getByTestId('model-picker-search') as HTMLInputElement

    fireEvent.keyDown(search, { key: 'ArrowUp' })
    expect(rows[30].dataset.kbd).toBe('true')
  })

  it('under a search, ↓ still starts at the top result so it agrees with Enter', async () => {
    const { dialog, list } = await openToList()
    await within(list).findAllByTestId('model-picker-row')
    const search = within(dialog).getByTestId('model-picker-search') as HTMLInputElement

    fireEvent.change(search, { target: { value: 'm-' } })
    fireEvent.keyDown(search, { key: 'ArrowDown' })
    expect(within(list).getAllByTestId('model-picker-row')[0].dataset.kbd).toBe('true')
  })
})

// A tablet wide enough for the dialog is still a tablet: an iPad in landscape is
// 1180px, well past the 860px drawer split, and this branch's only detail
// affordance was hover. The flyout — and every operator evidence badge on it —
// was therefore unreachable there, with no second surface to fall back to.
describe('<ModelPicker> dialog branch on a coarse pointer', () => {
  beforeEach(() => {
    chainNodes.mockReset()
    nodeDetails.mockReset()
    fakeSession = {
      warmRecord: { selectedOperatorId: null, selectedModelId: null },
      setSelectedModel: vi.fn(),
    }
    setMatchMediaCoarsePointer(true)
  })

  afterEach(() => {
    cleanup()
    setMatchMediaCoarsePointer(false)
    vi.restoreAllMocks()
  })

  it('a tap on the row chevron pins the flyout open, toggles it shut, and never selects', async () => {
    chainNodes.mockResolvedValue([makeOperator(1n, 'http://op.example')])
    nodeDetails.mockResolvedValue(
      aggregate([['glm-4.6', { inputUsdPer1m: 1.5, outputUsdPer1m: 6.0 }]]),
    )

    render(
      <Wrapper>
        <ModelPicker />
      </Wrapper>,
    )

    const dialog = await openDialog()
    // Still the dialog, not the drawer: the width split is unchanged and a
    // landscape tablet keeps the roomier surface.
    expect(screen.queryByTestId('model-picker-drawer')).toBeNull()
    const row = await within(dialog).findByTestId('model-picker-row')
    const chevron = within(row).getByTestId('model-picker-row-detail-chevron')
    expect(chevron.getAttribute('aria-expanded')).toBe('false')

    await act(async () => {
      fireEvent.click(chevron)
    })
    const card = await screen.findByTestId('model-picker-flyout', undefined, { timeout: 2000 })
    expect(detailModelId(card)).toBe('glm-4.6')
    expect(chevron.getAttribute('aria-expanded')).toBe('true')
    // The card's subject is marked in the list. Nothing else can light a row
    // here — there is no pointer on the card to report a hover.
    expect(row.dataset.inspected).toBe('true')
    // Inspecting is not choosing.
    expect(fakeSession.setSelectedModel).not.toHaveBeenCalled()

    // There is no hover-out gesture on a finger, so the same tap is the only way
    // back out.
    await act(async () => {
      fireEvent.click(chevron)
    })
    expect(screen.queryByTestId('model-picker-flyout')).toBeNull()
    expect(row.dataset.inspected).toBeUndefined()
    expect(fakeSession.setSelectedModel).not.toHaveBeenCalled()
  })

  // A hover really can be live on this device: touch browsers synthesise mouse
  // events, and `hoverIn` does not clear the tapped card. So the two coexist, and
  // the tap has to win for as long as its card is open.
  it('a hover cannot steal the card from a tap', async () => {
    chainNodes.mockResolvedValue([makeOperator(1n, 'http://op.example')])
    nodeDetails.mockResolvedValue(
      aggregate([
        ['glm-4.6', { inputUsdPer1m: 1.5, outputUsdPer1m: 6.0 }],
        ['gpt-5', { inputUsdPer1m: 2.0, outputUsdPer1m: 8.0 }],
      ]),
    )

    render(
      <Wrapper>
        <ModelPicker />
      </Wrapper>,
    )
    const dialog = await openDialog()
    const tapped = await rowFor(dialog, 'glm-4.6')
    const chevron = within(tapped).getByTestId('model-picker-row-detail-chevron')
    await act(async () => {
      fireEvent.click(chevron)
    })
    const card = await screen.findByTestId('model-picker-flyout', undefined, { timeout: 2000 })

    const other = await rowFor(dialog, 'gpt-5')
    armFlyoutHover(other)
    fireEvent.mouseEnter(other)
    // Past the 100ms hover-intent delay, so a steal would have happened by now.
    await new Promise((r) => setTimeout(r, 200))
    expect(detailModelId(card)).toBe('glm-4.6')
    expect(chevron.getAttribute('aria-expanded')).toBe('true')
    expect(other.dataset.inspected).toBeUndefined()
  })

  // Same hazard as the settled-hover case below, through the other door: a
  // hover-intent armed at tap time fires ~100ms later and sets `hoverId` unless
  // the tap cancelled its timer.
  it('a hover-intent armed at tap time never surfaces', async () => {
    chainNodes.mockResolvedValue([makeOperator(1n, 'http://op.example')])
    nodeDetails.mockResolvedValue(
      aggregate([
        ['glm-4.6', { inputUsdPer1m: 1.5, outputUsdPer1m: 6.0 }],
        ['gpt-5', { inputUsdPer1m: 2.0, outputUsdPer1m: 8.0 }],
      ]),
    )

    render(
      <Wrapper>
        <ModelPicker />
      </Wrapper>,
    )
    const dialog = await openDialog()
    const hovered = await rowFor(dialog, 'gpt-5')
    const tapped = await rowFor(dialog, 'glm-4.6')
    const chevron = within(tapped).getByTestId('model-picker-row-detail-chevron')

    // Arm the intent and tap WITHOUT waiting for it to settle.
    armFlyoutHover(hovered)
    fireEvent.mouseEnter(hovered)
    await act(async () => {
      fireEvent.click(chevron)
    })
    await screen.findByTestId('model-picker-flyout', undefined, { timeout: 2000 })
    await act(async () => {
      fireEvent.click(chevron)
    })
    // Long enough for a surviving intent timer to fire.
    await new Promise((r) => setTimeout(r, 200))
    expect(screen.queryByTestId('model-picker-flyout')).toBeNull()
  })

  // The safe-triangle listener is a DOCUMENT-level mousemove plus a `bridging`
  // flag, and only a definite pointer landing tears it down. A tap is such a
  // landing; without the teardown the listener outlives the card.
  it('a tap tears down the hover safe area it interrupted', async () => {
    chainNodes.mockResolvedValue([makeOperator(1n, 'http://op.example')])
    nodeDetails.mockResolvedValue(
      aggregate([
        ['glm-4.6', { inputUsdPer1m: 1.5, outputUsdPer1m: 6.0 }],
        ['gpt-5', { inputUsdPer1m: 2.0, outputUsdPer1m: 8.0 }],
      ]),
    )

    render(
      <Wrapper>
        <ModelPicker />
      </Wrapper>,
    )
    const dialog = await openDialog()
    const hovered = await rowFor(dialog, 'gpt-5')
    armFlyoutHover(hovered)
    fireEvent.mouseEnter(hovered)
    await screen.findByTestId('model-picker-flyout', undefined, { timeout: 2000 })

    // Leaving the row arms the safe area (a card is open), which is what attaches
    // the document listener.
    const added: unknown[] = []
    const removed: unknown[] = []
    const addSpy = vi.spyOn(document, 'addEventListener').mockImplementation((type, fn, opts) => {
      if (type === 'mousemove') added.push(fn)
      return Document.prototype.addEventListener.call(document, type, fn, opts)
    })
    const removeSpy = vi
      .spyOn(document, 'removeEventListener')
      .mockImplementation((type, fn, opts) => {
        if (type === 'mousemove') removed.push(fn)
        return Document.prototype.removeEventListener.call(document, type, fn, opts)
      })
    try {
      fireEvent.mouseLeave(hovered)
      expect(added.length).toBeGreaterThan(0)

      const tapped = await rowFor(dialog, 'glm-4.6')
      await act(async () => {
        fireEvent.click(within(tapped).getByTestId('model-picker-row-detail-chevron'))
      })
      expect(removed).toEqual(added)
    } finally {
      addSpy.mockRestore()
      removeSpy.mockRestore()
    }
  })

  // Every badge that moved off HoverCard, in one pass. Each one could be
  // reverted to the hover-only primitive on its own and the suite would not
  // notice — and each one's panel is the only place the badge's single word is
  // explained, so a silent revert is a silent loss of the evidence.
  it.each([
    ['model-picker-detail-operator-attestation', 'model-picker-detail-operator-attestation-detail'],
    ['model-picker-detail-operator-retention', 'model-picker-detail-operator-retention-detail'],
    [
      'model-picker-detail-operator-unverifiable',
      'model-picker-detail-operator-unverifiable-detail',
    ],
  ])('a tap on %s opens its evidence', async (badgeId, detailId) => {
    chainNodes.mockResolvedValue([makeOperator(1n, 'http://tee.example')])
    nodeDetails.mockResolvedValue({
      ...aggregate([
        [
          'glm-4.6',
          {
            inputUsdPer1m: 1.5,
            outputUsdPer1m: 6.0,
            retention: 'upstream_enforced',
            weightsUnverifiable: true,
          },
        ],
      ]),
      tee: fakeTeeStatus(),
    })

    render(
      <Wrapper>
        <ModelPicker />
      </Wrapper>,
    )
    const dialog = await openDialog()
    const row = await within(dialog).findByTestId('model-picker-row')
    await act(async () => {
      fireEvent.click(within(row).getByTestId('model-picker-row-detail-chevron'))
    })
    const card = await screen.findByTestId('model-picker-flyout', undefined, { timeout: 2000 })
    const badge = await waitFor(() => within(card).getByTestId(badgeId))

    await act(async () => {
      fireEvent.click(badge)
    })
    expect(await screen.findByTestId(detailId, undefined, { timeout: 2000 })).toBeTruthy()
  })

  // The call site, through the real card: `modelId` is optional, so dropping it
  // or passing the row's id type-checks. The row merges two spellings of one
  // model, and each node's page must name that node's own spelling. Passing
  // the row's id would print the same sentence on both pages.
  it('the attestation card says whether this node signed the model', async () => {
    chainNodes.mockResolvedValue([
      makeOperator(1n, 'http://tee1.example'),
      makeOperator(2n, 'http://tee2.example'),
    ])
    const digest = 'd'.repeat(64)
    nodeDetails.mockImplementation(async (url: string) => ({
      ...aggregate([
        [
          url === 'http://tee1.example' ? 'glm-4.6' : 'vendor/glm-4.6',
          { inputUsdPer1m: 1.5, outputUsdPer1m: 6.0, weightsDigest: digest },
        ],
      ]),
      // Both nodes' evidence names the same model list; each page must still
      // judge its own node's spelling against it.
      tee: fakeTeeStatus({ attestedModelIds: ['glm-4.6'] }),
    }))

    render(
      <Wrapper>
        <ModelPicker />
      </Wrapper>,
    )
    const dialog = await openDialog()
    const row = await within(dialog).findByTestId('model-picker-row')
    await act(async () => {
      fireEvent.click(within(row).getByTestId('model-picker-row-detail-chevron'))
    })
    const card = await screen.findByTestId('model-picker-flyout', undefined, { timeout: 2000 })
    await within(card).findByTestId('model-picker-detail-operator-next')
    const toggleBadge = () =>
      act(async () => {
        fireEvent.click(within(card).getByTestId('model-picker-detail-operator-attestation'))
      })
    const summaryFor = async (operatorId: string) => {
      pageFlyoutTo(card, operatorId)
      await toggleBadge()
      const summary = await screen.findByTestId(
        'model-picker-detail-attestation-summary',
        undefined,
        { timeout: 2000 },
      )
      const text = summary.textContent ?? ''
      await toggleBadge()
      await waitFor(() =>
        expect(screen.queryByTestId('model-picker-detail-attestation-summary')).toBeNull(),
      )
      return text
    }
    expect(await summaryFor('1')).toContain('glm-4.6 is on it')
    expect(await summaryFor('2')).toContain('vendor/glm-4.6 is not on it')
  })

  // The fourth migrated badge. It needs its own case because it shares a testid
  // with the tier badge above and renders only when the node stated no posture.
  it('a tap on the "not stated" retention chip opens its evidence', async () => {
    chainNodes.mockResolvedValue([makeOperator(1n, 'http://op.example')])
    nodeDetails.mockResolvedValue(
      aggregate([['glm-4.6', { inputUsdPer1m: 1.5, outputUsdPer1m: 6.0 }]]),
    )

    render(
      <Wrapper>
        <ModelPicker />
      </Wrapper>,
    )
    const dialog = await openDialog()
    const row = await within(dialog).findByTestId('model-picker-row')
    await act(async () => {
      fireEvent.click(within(row).getByTestId('model-picker-row-detail-chevron'))
    })
    const card = await screen.findByTestId('model-picker-flyout', undefined, { timeout: 2000 })
    const badge = await waitFor(() =>
      within(card).getByTestId('model-picker-detail-operator-retention'),
    )
    expect(badge.dataset.tone).toBe('unstated')

    await act(async () => {
      fireEvent.click(badge)
    })
    await screen.findByTestId('model-picker-detail-operator-retention-detail', undefined, {
      timeout: 2000,
    })
  })

  it('narrowing the list drops the pin, so no card outlives the row it describes', async () => {
    chainNodes.mockResolvedValue([makeOperator(1n, 'http://op.example')])
    nodeDetails.mockResolvedValue(
      aggregate([
        ['glm-4.6', { inputUsdPer1m: 1.5, outputUsdPer1m: 6.0 }],
        ['gpt-5', { inputUsdPer1m: 2.0, outputUsdPer1m: 8.0 }],
      ]),
    )

    render(
      <Wrapper>
        <ModelPicker />
      </Wrapper>,
    )

    const dialog = await openDialog()
    const row = await rowFor(dialog, 'glm-4.6')
    await act(async () => {
      fireEvent.click(within(row).getByTestId('model-picker-row-detail-chevron'))
    })
    await screen.findByTestId('model-picker-flyout', undefined, { timeout: 2000 })

    await act(async () => {
      fireEvent.change(within(dialog).getByTestId('model-picker-search'), {
        target: { value: 'gpt' },
      })
    })
    expect(screen.queryByTestId('model-picker-flyout')).toBeNull()
    // An absent flyout is also what a CRASHED picker looks like — the router's
    // catch boundary unmounts it and every query goes null — so the surviving
    // list has to be asserted here too, or this test passes on a render throw.
    expect(screen.queryByTestId('model-picker-dialog')).not.toBeNull()
    expect((await rowFor(dialog, 'gpt-5')).dataset.modelId).toBe('gpt-5')
  })

  // An iPad with a keyboard reports a coarse pointer, so both inputs are live on
  // one device. THE REGRESSION: `kbdId` outranked the tap and no tap cleared it,
  // so a single ArrowDown made every chevron inert — the tapped row lit and
  // reported `aria-expanded="true"` over a card showing the keyboard's row.
  it('a tap wins over the keyboard cursor, and an arrow key takes the card back', async () => {
    chainNodes.mockResolvedValue([makeOperator(1n, 'http://op.example')])
    nodeDetails.mockResolvedValue(
      aggregate([
        ['glm-4.6', { inputUsdPer1m: 1.5, outputUsdPer1m: 6.0 }],
        ['gpt-5', { inputUsdPer1m: 2.0, outputUsdPer1m: 8.0 }],
      ]),
    )

    render(
      <Wrapper>
        <ModelPicker />
      </Wrapper>,
    )

    const dialog = await openDialog()
    await within(dialog).findAllByTestId('model-picker-row')
    const search = within(dialog).getByTestId('model-picker-search')
    // Two presses: the first lands on the Auto row, which deliberately has no
    // flyout, the second on the first model row — whose card then opens.
    fireEvent.keyDown(search, { key: 'ArrowDown' })
    fireEvent.keyDown(search, { key: 'ArrowDown' })
    let card = await screen.findByTestId('model-picker-flyout', undefined, { timeout: 2000 })
    const kbdModel = detailModelId(card)

    // Tapping the OTHER row's chevron moves the card to it.
    const other = (await within(dialog).findAllByTestId('model-picker-row')).find(
      (r) => r.dataset.modelId !== kbdModel,
    )!
    const chevron = within(other).getByTestId('model-picker-row-detail-chevron')
    await act(async () => {
      fireEvent.click(chevron)
    })
    card = await screen.findByTestId('model-picker-flyout', undefined, { timeout: 2000 })
    expect(chevron.getAttribute('aria-expanded')).toBe('true')
    expect(detailModelId(card)).toBe(other.dataset.modelId)
    expect(detailModelId(card)).not.toBe(kbdModel)

    // And an arrow key takes it back: the chevron stops claiming to be open, and
    // the card follows the keyboard cursor again. (The first press resets to the
    // Auto row, which has no card — the tap cleared the index it would have
    // resumed from.)
    fireEvent.keyDown(search, { key: 'ArrowDown' })
    await waitFor(() => expect(chevron.getAttribute('aria-expanded')).toBe('false'))
    fireEvent.keyDown(search, { key: 'ArrowDown' })
    card = await screen.findByTestId('model-picker-flyout', undefined, { timeout: 2000 })
    expect(detailModelId(card)).toBe(kbdModel)
  })

  // A touch browser synthesises mouse events, so `hoverId` really can be set on
  // this device. Closing the tapped card must not then uncover a card for
  // whatever row the synthesised movement passed over.
  it('closing a tapped card closes the flyout outright, with a live hover underneath', async () => {
    chainNodes.mockResolvedValue([makeOperator(1n, 'http://op.example')])
    nodeDetails.mockResolvedValue(
      aggregate([
        ['glm-4.6', { inputUsdPer1m: 1.5, outputUsdPer1m: 6.0 }],
        ['gpt-5', { inputUsdPer1m: 2.0, outputUsdPer1m: 8.0 }],
      ]),
    )

    render(
      <Wrapper>
        <ModelPicker />
      </Wrapper>,
    )

    const dialog = await openDialog()
    const hovered = await rowFor(dialog, 'gpt-5')
    // Arm the hover gate and settle a hoverId on the OTHER row, exactly as a
    // synthesised mousemove would.
    armFlyoutHover(hovered)
    fireEvent.mouseEnter(hovered)
    await screen.findByTestId('model-picker-flyout', undefined, { timeout: 2000 })

    const tapped = await rowFor(dialog, 'glm-4.6')
    const chevron = within(tapped).getByTestId('model-picker-row-detail-chevron')
    await act(async () => {
      fireEvent.click(chevron)
    })
    await act(async () => {
      fireEvent.click(chevron)
    })
    await waitFor(() => expect(screen.queryByTestId('model-picker-flyout')).toBeNull())
  })

  // The placement has to RE-measure when a hover-opened card becomes a
  // tap-opened one: `visible` never changes across that transition, so an effect
  // that doesn't watch the flip leaves the card on the right edge — covering the
  // chevron that is now its only dismissal.
  it('re-measures when a hovered card becomes a tapped one', async () => {
    chainNodes.mockResolvedValue([makeOperator(1n, 'http://op.example')])
    nodeDetails.mockResolvedValue(
      aggregate([['glm-4.6', { inputUsdPer1m: 1.5, outputUsdPer1m: 6.0 }]]),
    )

    render(
      <Wrapper>
        <ModelPicker />
      </Wrapper>,
    )
    const dialog = await openDialog()
    const row = await within(dialog).findByTestId('model-picker-row')

    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1000 })
    const rectSpy = vi.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue({
      left: 260,
      right: 740,
      top: 0,
      bottom: 600,
      width: 480,
      height: 600,
      x: 260,
      y: 0,
      toJSON: () => ({}),
    } as DOMRect)
    try {
      armFlyoutHover(row)
      fireEvent.mouseEnter(row)
      const card = await screen.findByTestId('model-picker-flyout', undefined, { timeout: 2000 })
      // Hover-opened: pinned to the viewport's RIGHT edge (1000 − 16 − 320 − 260).
      await waitFor(() => expect(card.style.left).toBe('404px'))

      await act(async () => {
        fireEvent.click(within(row).getByTestId('model-picker-row-detail-chevron'))
      })
      // Tap-opened: mirrored to the LEFT edge (16 − 260).
      await waitFor(() => expect(card.style.left).toBe('-244px'))
    } finally {
      rectSpy.mockRestore()
    }
  })

  // The guard covers the reshapes no effect can see. Unfavoriting from inside the
  // open card empties the Favorites list under it, while `rowById` — which spans
  // the whole catalog — still resolves the row happily.
  it('unfavoriting the open row from its own card closes the card', async () => {
    localStorage.setItem(FAVORITES_STORAGE_KEY, JSON.stringify(['glm-4.6']))
    chainNodes.mockResolvedValue([makeOperator(1n, 'http://op.example')])
    nodeDetails.mockResolvedValue(
      aggregate([['glm-4.6', { inputUsdPer1m: 1.5, outputUsdPer1m: 6.0 }]]),
    )

    render(
      <Wrapper>
        <ModelPicker />
      </Wrapper>,
    )
    const dialog = await openDialog()
    await act(async () => {
      fireEvent.click(within(dialog).getByTestId('model-picker-pill-favorites'))
    })
    const row = await within(dialog).findByTestId('model-picker-row')
    await act(async () => {
      fireEvent.click(within(row).getByTestId('model-picker-row-detail-chevron'))
    })
    const card = await screen.findByTestId('model-picker-flyout', undefined, { timeout: 2000 })

    await act(async () => {
      fireEvent.click(within(card).getByTestId('model-picker-row-favorite-toggle'))
    })
    await waitFor(() => expect(screen.queryByTestId('model-picker-flyout')).toBeNull())
    localStorage.removeItem(FAVORITES_STORAGE_KEY)
  })

  // The guard alone would only HIDE the card: the id it hid is still stored, so
  // clearing the search brings the row back and the card with it, unbidden.
  it('clearing the search does not bring a dropped card back', async () => {
    chainNodes.mockResolvedValue([makeOperator(1n, 'http://op.example')])
    nodeDetails.mockResolvedValue(
      aggregate([
        ['glm-4.6', { inputUsdPer1m: 1.5, outputUsdPer1m: 6.0 }],
        ['gpt-5', { inputUsdPer1m: 2.0, outputUsdPer1m: 8.0 }],
      ]),
    )

    render(
      <Wrapper>
        <ModelPicker />
      </Wrapper>,
    )
    const dialog = await openDialog()
    const row = await rowFor(dialog, 'glm-4.6')
    await act(async () => {
      fireEvent.click(within(row).getByTestId('model-picker-row-detail-chevron'))
    })
    await screen.findByTestId('model-picker-flyout', undefined, { timeout: 2000 })

    const search = within(dialog).getByTestId('model-picker-search')
    await act(async () => {
      fireEvent.change(search, { target: { value: 'gpt' } })
    })
    expect(screen.queryByTestId('model-picker-flyout')).toBeNull()

    await act(async () => {
      fireEvent.change(search, { target: { value: '' } })
    })
    await within(dialog).findAllByTestId('model-picker-row')
    expect(screen.queryByTestId('model-picker-flyout')).toBeNull()
  })

  // Neither side fits below ~1164px, so every tablet in the 860–1163px band
  // overlaps — and the right edge is where the chevrons and the dialog's close
  // button live. A tap-opened card that covered them would have no dismissal.
  it('a tap-opened card overlaps to the LEFT edge, clear of the chevron that closes it', async () => {
    chainNodes.mockResolvedValue([makeOperator(1n, 'http://op.example')])
    nodeDetails.mockResolvedValue(
      aggregate([['glm-4.6', { inputUsdPer1m: 1.5, outputUsdPer1m: 6.0 }]]),
    )

    render(
      <Wrapper>
        <ModelPicker />
      </Wrapper>,
    )
    const dialog = await openDialog()
    const row = await within(dialog).findByTestId('model-picker-row')

    // Viewport 1000px, dialog centered at 260..740: no room either side.
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1000 })
    const rectSpy = vi.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue({
      left: 260,
      right: 740,
      top: 0,
      bottom: 600,
      width: 480,
      height: 600,
      x: 260,
      y: 0,
      toJSON: () => ({}),
    } as DOMRect)
    try {
      await act(async () => {
        fireEvent.click(within(row).getByTestId('model-picker-row-detail-chevron'))
      })
      const card = await screen.findByTestId('model-picker-flyout', undefined, { timeout: 2000 })
      await waitFor(() => expect(card.dataset.side).toBe('overlap'))
      // Viewport left edge + 16, in dialog-local coordinates: 16 − 260.
      expect(card.style.left).toBe('-244px')
    } finally {
      rectSpy.mockRestore()
    }
  })

  // The badge popups inside the flyout portal to document.body, i.e. OUTSIDE the
  // DialogContent the flyout deliberately lives in. Radix's layer stack is then
  // the only thing between "tap the retention badge" and "the whole picker
  // dismisses", so the combination is worth a test of its own.
  it('a badge tap inside the flyout opens its evidence and leaves the dialog open', async () => {
    chainNodes.mockResolvedValue([makeOperator(1n, 'http://op.example')])
    nodeDetails.mockResolvedValue(
      aggregate([
        ['glm-4.6', { inputUsdPer1m: 1.5, outputUsdPer1m: 6.0, retention: 'upstream_enforced' }],
      ]),
    )

    render(
      <Wrapper>
        <ModelPicker />
      </Wrapper>,
    )
    const dialog = await openDialog()
    const row = await within(dialog).findByTestId('model-picker-row')
    await act(async () => {
      fireEvent.click(within(row).getByTestId('model-picker-row-detail-chevron'))
    })
    const card = await screen.findByTestId('model-picker-flyout', undefined, { timeout: 2000 })
    const badge = await waitFor(() =>
      within(card).getByTestId('model-picker-detail-operator-retention'),
    )

    await act(async () => {
      fireEvent.click(badge)
    })
    await screen.findByTestId('model-picker-detail-operator-retention-detail', undefined, {
      timeout: 2000,
    })
    expect(screen.queryByTestId('model-picker-dialog')).not.toBeNull()
    expect(screen.queryByTestId('model-picker-flyout')).not.toBeNull()
    expect(fakeSession.setSelectedModel).not.toHaveBeenCalled()
  })

  // The row body opens Deposit for an unaffordable model; only the chevron's
  // stopPropagation keeps a details tap off that path.
  it('the chevron inspects an unaffordable row instead of opening Deposit', async () => {
    fakeUsdcBaseUnits = 0n // unfunded, so any paid model is locked
    chainNodes.mockResolvedValue([makeOperator(1n, 'http://op.example')])
    nodeDetails.mockResolvedValue(aggregate([['pricey', { inputUsdPer1m: 1, outputUsdPer1m: 5 }]]))

    render(
      <Wrapper>
        <ModelPicker />
      </Wrapper>,
    )
    const dialog = await openDialog()
    const row = await within(dialog).findByTestId('model-picker-row')
    await waitFor(() => expect(row.dataset.unaffordable).toBe('true'))

    await act(async () => {
      fireEvent.click(within(row).getByTestId('model-picker-row-detail-chevron'))
    })
    await screen.findByTestId('model-picker-flyout', undefined, { timeout: 2000 })
    // Still the picker, not the funding modal the row body would have opened.
    expect(screen.queryByTestId('model-picker-dialog')).not.toBeNull()
    fakeUsdcBaseUnits = null
  })

  // The mouse affordance is unchanged, and the chevron must not follow it there:
  // hover already opens the card, so a second control would be noise on every row.
  it('renders no chevron on a fine pointer', async () => {
    setMatchMediaCoarsePointer(false)
    chainNodes.mockResolvedValue([makeOperator(1n, 'http://op.example')])
    nodeDetails.mockResolvedValue(
      aggregate([['glm-4.6', { inputUsdPer1m: 1.5, outputUsdPer1m: 6.0 }]]),
    )

    render(
      <Wrapper>
        <ModelPicker />
      </Wrapper>,
    )

    const dialog = await openDialog()
    const row = await within(dialog).findByTestId('model-picker-row')
    expect(within(row).queryByTestId('model-picker-row-detail-chevron')).toBeNull()
  })
})

describe('<ModelPicker> mobile branch', () => {
  beforeEach(() => {
    chainNodes.mockReset()
    nodeDetails.mockReset()
    fakeSession = {
      warmRecord: { selectedOperatorId: null, selectedModelId: null },
      setSelectedModel: vi.fn(),
    }
    setMatchMediaMobile(true)
  })

  afterEach(() => {
    cleanup()
    setMatchMediaMobile(false)
    setMatchMediaCoarsePointer(false)
    vi.restoreAllMocks()
  })

  async function openDrawer() {
    const toggle = await screen.findByTestId('model-picker-toggle')
    await act(async () => {
      fireEvent.pointerDown(toggle, { button: 0 })
      fireEvent.click(toggle)
    })
    return await screen.findByTestId('model-picker-drawer')
  }

  it('renders a Drawer (not a Dialog), filters by search, and commits selection on row click', async () => {
    const op = makeOperator(1n, 'http://op.example')
    chainNodes.mockResolvedValue([op])
    nodeDetails.mockResolvedValue(
      aggregate([
        ['glm-4.6', { inputUsdPer1m: 1.5, outputUsdPer1m: 6.0 }],
        ['gpt-5', { inputUsdPer1m: 2.0, outputUsdPer1m: 8.0 }],
      ]),
    )

    render(
      <Wrapper>
        <ModelPicker />
      </Wrapper>,
    )

    const drawer = await openDrawer()
    // Mobile uses Drawer, not Dialog.
    expect(screen.queryByTestId('model-picker-dialog')).toBeNull()

    const list = await within(drawer).findByTestId('model-picker-list')
    const rows = await within(list).findAllByTestId('model-picker-row')
    expect(rows).toHaveLength(2)

    // Search filters in place.
    const search = within(drawer).getByTestId('model-picker-search') as HTMLInputElement
    fireEvent.change(search, { target: { value: 'gpt' } })
    const filtered = within(drawer).getAllByTestId('model-picker-row')
    expect(filtered).toHaveLength(1)
    expect(filtered[0].dataset.modelId).toBe('gpt-5')

    // Click commits the pair atomically. The setSelected mock returns
    // undefined synchronously; the async onPick handler then sets the
    // open-state to false in a follow-up microtask.
    await act(async () => {
      fireEvent.click(filtered[0])
    })
    expect(fakeSession.setSelectedModel).toHaveBeenCalledWith({
      operatorId: 1n,
      modelId: 'gpt-5',
      autoMode: false,
      requireTee: false,
    })
  })

  it('drawer opens scrolled to the selected row', async () => {
    chainNodes.mockResolvedValue([makeOperator(1n, 'http://op.example')])
    nodeDetails.mockResolvedValue(manyModels())
    fakeSession.warmRecord = { selectedOperatorId: 1n, selectedModelId: 'm-30' }
    const restoreLayout = stubPickerLayout()
    try {
      render(
        <Wrapper>
          <ModelPicker />
        </Wrapper>,
      )
      const drawer = await openDrawer()
      const list = await within(drawer).findByTestId('model-picker-list')
      await within(list).findAllByTestId('model-picker-row')

      await waitFor(() => expect(list.scrollTop).toBe(REVEAL_EXPECTED_TOP))
    } finally {
      restoreLayout()
    }
  })

  it('rows carry a detail chevron instead of a hover affordance on mobile (touch has no hover)', async () => {
    const op = makeOperator(1n, 'http://op.example')
    chainNodes.mockResolvedValue([op])
    nodeDetails.mockResolvedValue(
      aggregate([['glm-4.6', { inputUsdPer1m: 1.5, outputUsdPer1m: 6.0 }]]),
    )

    render(
      <Wrapper>
        <ModelPicker />
      </Wrapper>,
    )
    await openDrawer()
    const row = await screen.findByTestId('model-picker-row')
    expect(within(row).getByTestId('model-picker-row-detail-chevron')).toBeTruthy()
    expect(screen.queryByTestId('model-picker-flyout')).toBeNull()
  })

  it('drill-in: the row chevron opens the detail pane WITHOUT selecting; back returns; the CTA commits', async () => {
    const op = makeOperator(1n, 'http://op.example')
    chainNodes.mockResolvedValue([op])
    nodeDetails.mockResolvedValue(
      aggregate([
        ['glm-4.6', { inputUsdPer1m: 1.5, outputUsdPer1m: 6.0 }],
        ['gpt-5', { inputUsdPer1m: 2.0, outputUsdPer1m: 8.0 }],
      ]),
    )

    render(
      <Wrapper>
        <ModelPicker />
      </Wrapper>,
    )
    const drawer = await openDrawer()
    const rows = await within(drawer).findAllByTestId('model-picker-row')
    const row = rows.find((r) => r.dataset.modelId === 'glm-4.6')!

    const panes = within(drawer).getByTestId('model-picker-drawer-panes')
    expect(panes.dataset.pane).toBe('list')

    // Chevron slides to detail without committing a selection.
    await act(async () => {
      fireEvent.click(within(row).getByTestId('model-picker-row-detail-chevron'))
    })
    expect(panes.dataset.pane).toBe('detail')
    expect(fakeSession.setSelectedModel).not.toHaveBeenCalled()

    // Back returns to the list pane, still without selecting.
    await act(async () => {
      fireEvent.click(within(drawer).getByTestId('model-picker-detail-back'))
    })
    expect(panes.dataset.pane).toBe('list')
    expect(fakeSession.setSelectedModel).not.toHaveBeenCalled()

    // Re-open detail and commit via the CTA.
    await act(async () => {
      fireEvent.click(within(row).getByTestId('model-picker-row-detail-chevron'))
    })
    await act(async () => {
      fireEvent.click(within(drawer).getByTestId('model-picker-detail-cta'))
    })
    expect(fakeSession.setSelectedModel).toHaveBeenCalledWith({
      operatorId: 1n,
      modelId: 'glm-4.6',
      autoMode: false,
      requireTee: false,
    })
  })

  // THE REGRESSION this covers: the retention and attestation badges hung their
  // evidence off a HoverCard, which binds pointer enter/leave and nothing else.
  // On a touch device the badge rendered its one word and the sentence saying
  // what that word commits to was unreachable — no gesture opened it. See
  // components/ui/detail-popup.tsx.
  it('tapping the retention badge opens its evidence, without committing the model', async () => {
    setMatchMediaCoarsePointer(true)
    chainNodes.mockResolvedValue([makeOperator(1n, 'http://op.example')])
    nodeDetails.mockResolvedValue(
      aggregate([
        ['glm-4.6', { inputUsdPer1m: 1.5, outputUsdPer1m: 6.0, retention: 'upstream_enforced' }],
      ]),
    )

    render(
      <Wrapper>
        <ModelPicker />
      </Wrapper>,
    )

    const drawer = await openDrawer()
    const row = await within(drawer).findByTestId('model-picker-row')
    await act(async () => {
      fireEvent.click(within(row).getByTestId('model-picker-row-detail-chevron'))
    })
    const detail = within(drawer).getByTestId('model-picker-detail')
    const badge = await waitFor(() =>
      within(detail).getByTestId('model-picker-detail-operator-retention'),
    )

    // A tap, not a hover. Click alone: the Popover trigger opens on click, and
    // a `pointerDown` inside the drawer reaches vaul's drag handler, which calls
    // `setPointerCapture` — absent from jsdom's element, so it throws.
    await act(async () => {
      fireEvent.click(badge)
    })
    const evidence = await screen.findByTestId(
      'model-picker-detail-operator-retention-detail',
      undefined,
      // Matching the timeout every other badge-popup assertion in this file
      // uses: the card mounts through a portal behind Radix's own state update.
      { timeout: 2000 },
    )
    // The `upstream_enforced` sentence specifically, so opening the WRONG card
    // (or an empty one) fails here rather than passing on any non-empty text.
    expect(
      within(evidence).getByTestId('model-picker-detail-retention-upstream').textContent,
    ).toContain(retentionCopy('upstream_enforced')?.detail)
    // Reading the evidence is not choosing the model — the tap must not reach
    // the surfaces around the badge.
    expect(fakeSession.setSelectedModel).not.toHaveBeenCalled()
  })

  it('drill-in detail pages serving operators; committing a non-default one commits THAT (operator, model) pair', async () => {
    // Image tools off so the cheaper toolless op1 stays the row default; op2
    // (pricier, image tools) is reachable via the detail pane's operator pager.
    localStorage.setItem('hayai:maxImagesPerRequest', '0')
    const op1 = makeOperator(1n, 'http://op1.example')
    const op2 = makeOperator(2n, 'http://op2.example')
    chainNodes.mockResolvedValue([op1, op2])
    nodeDetails.mockImplementation(async (url: string) => {
      if (url === 'http://op1.example') {
        return aggregate([['gemma', { inputUsdPer1m: 0.5, outputUsdPer1m: 5 }]])
      }
      return aggregate([
        ['gemma', { inputUsdPer1m: 5, outputUsdPer1m: 25, imageToolRateMicroUsdc: 80000 }],
      ])
    })

    render(
      <Wrapper>
        <ModelPicker />
      </Wrapper>,
    )

    const drawer = await openDrawer()
    const row = await within(drawer).findByTestId('model-picker-row')
    expect(row.dataset.operatorId).toBe('1')

    await act(async () => {
      fireEvent.click(within(row).getByTestId('model-picker-row-detail-chevron'))
    })
    const detail = within(drawer).getByTestId('model-picker-detail')

    // Wait for op2's probe to resolve so the pager (2 serving operators) renders.
    // Pager interactions run OUTSIDE act(): each fireEvent flushes its own render
    // so `pageFlyoutTo` can observe the advanced operator — an outer act() would
    // batch those updates and the center id would never change mid-loop.
    await within(detail).findByTestId('model-picker-detail-operator-next')

    // Page the drill-in's operator pager to op2 and read its image price via the
    // Image tab — its in-loop generation tool cap = $0.08.
    pageFlyoutTo(detail, '2')
    fireEvent.click(within(detail).getByTestId('model-picker-detail-pricing-tab-image'))
    expect(within(detail).getByTestId('model-picker-image-price-generate').textContent).toContain(
      '$0.08',
    )

    // Committing op2 commits the NON-default (op2, gemma) pair — same path as the
    // desktop flyout, on touch.
    fireEvent.click(within(detail).getByTestId('model-picker-detail-use-operator'))
    expect(fakeSession.setSelectedModel).toHaveBeenCalledWith({
      operatorId: 2n,
      modelId: 'gemma',
      autoMode: false,
      requireTee: false,
    })
    localStorage.removeItem('hayai:maxImagesPerRequest')
  })
})

describe('<ModelPicker> auto-mode row', () => {
  beforeEach(() => {
    chainNodes.mockReset()
    nodeDetails.mockReset()
    fakeSession = {
      warmRecord: {
        selectedOperatorId: 1n,
        selectedModelId: 'glm-4.6',
        autoMode: false,
      },
      setSelectedModel: vi.fn(),
    }
  })

  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
  })

  it('renders the Auto row at position 0; selecting it commits autoMode=true and preserves the persisted (operatorId, modelId)', async () => {
    const op = makeOperator(1n, 'http://op.example')
    chainNodes.mockResolvedValue([op])
    nodeDetails.mockResolvedValue(
      aggregate([['glm-4.6', { inputUsdPer1m: 1.5, outputUsdPer1m: 6.0 }]]),
    )

    render(
      <Wrapper>
        <ModelPicker />
      </Wrapper>,
    )
    const dialog = await openDialog()
    const list = await within(dialog).findByTestId('model-picker-list')
    const autoRow = within(list).getByTestId('model-picker-auto-row')
    expect(autoRow).toBeTruthy()

    // Position-0 check: Auto row precedes the first model row in the
    // listbox's flat child order.
    const modelRows = within(list).getAllByTestId('model-picker-row')
    const allRows = list.querySelectorAll(
      '[data-testid="model-picker-auto-row"], [data-testid="model-picker-row"]',
    )
    expect(allRows[0]).toBe(autoRow)
    expect(modelRows.length).toBeGreaterThan(0)

    // Click commits autoMode=true while preserving the existing
    // (operatorId, modelId) — the manual-override fallback stays one
    // click away.
    await act(async () => {
      fireEvent.click(autoRow)
    })
    expect(fakeSession.setSelectedModel).toHaveBeenCalledWith({
      operatorId: 1n,
      modelId: 'glm-4.6',
      autoMode: true,
    })
  })

  it('shows "Auto" on the composer pill and emits data-auto-mode="true" while in auto-mode posture', async () => {
    fakeSession = {
      warmRecord: {
        selectedOperatorId: 1n,
        selectedModelId: 'glm-4.6',
        autoMode: true,
      },
      setSelectedModel: vi.fn(),
    }
    const op = makeOperator(1n, 'http://op.example')
    chainNodes.mockResolvedValue([op])
    nodeDetails.mockResolvedValue(
      aggregate([['glm-4.6', { inputUsdPer1m: 1.5, outputUsdPer1m: 6.0 }]]),
    )

    render(
      <Wrapper>
        <ModelPicker />
      </Wrapper>,
    )
    const toggle = await screen.findByTestId('model-picker-toggle')
    expect(toggle.dataset.autoMode).toBe('true')
    const label = await screen.findByTestId('model-picker-current')
    expect(label.textContent).toBe('Auto')
  })

  it('selecting a specific model row from auto-mode flips autoMode back to false', async () => {
    fakeSession = {
      warmRecord: {
        selectedOperatorId: 1n,
        selectedModelId: 'glm-4.6',
        autoMode: true,
      },
      setSelectedModel: vi.fn(),
    }
    const op = makeOperator(1n, 'http://op.example')
    chainNodes.mockResolvedValue([op])
    nodeDetails.mockResolvedValue(
      aggregate([
        ['glm-4.6', { inputUsdPer1m: 1.5, outputUsdPer1m: 6.0 }],
        ['gpt-5', { inputUsdPer1m: 2.0, outputUsdPer1m: 8.0 }],
      ]),
    )

    render(
      <Wrapper>
        <ModelPicker />
      </Wrapper>,
    )
    const dialog = await openDialog()
    const list = await within(dialog).findByTestId('model-picker-list')
    const rows = await within(list).findAllByTestId('model-picker-row')
    const gpt = rows.find((r) => r.dataset.modelId === 'gpt-5')!
    await act(async () => {
      fireEvent.click(gpt)
    })
    expect(fakeSession.setSelectedModel).toHaveBeenCalledWith({
      operatorId: 1n,
      modelId: 'gpt-5',
      autoMode: false,
      requireTee: false,
    })
  })

  it('does not mark the fallback (operator, model) pair as selected in the flyout while Auto drives', async () => {
    fakeSession = {
      warmRecord: {
        selectedOperatorId: 1n,
        selectedModelId: 'glm-4.6',
        autoMode: true,
      },
      setSelectedModel: vi.fn(),
    }
    // Two operators so the pager's selection control renders — the case where a
    // stale "Selected" pill would be visible if Auto weren't gating it.
    const op1 = makeOperator(1n, 'http://op1.example')
    const op2 = makeOperator(2n, 'http://op2.example')
    chainNodes.mockResolvedValue([op1, op2])
    nodeDetails.mockResolvedValue(
      aggregate([['glm-4.6', { inputUsdPer1m: 1.5, outputUsdPer1m: 6.0 }]]),
    )

    render(
      <Wrapper>
        <ModelPicker />
      </Wrapper>,
    )
    const dialog = await openDialog()
    const row = await within(dialog).findByTestId('model-picker-row')
    // The row itself already gates on !autoMode…
    expect(row.getAttribute('aria-selected')).toBe('false')

    // …and so must the flyout: under Auto the persisted (operator, model) pair
    // is only the manual-override fallback, not the active selection — so even
    // the persisted op1 shows the "Use this operator" control, never the
    // "Selected for this model" pill.
    armFlyoutHover(row)
    fireEvent.mouseEnter(row)
    const card = await screen.findByTestId('model-picker-flyout', undefined, { timeout: 2000 })
    pageFlyoutTo(card, '1')
    expect(within(card).queryByTestId('model-picker-detail-operator-selected')).toBeNull()
    expect(within(card).getByTestId('model-picker-detail-use-operator')).toBeTruthy()
  })
})

// Ninth ui-uplift cycle:
// Text/Image default categorisation, Text/Image/Favorites pill filter,
// localStorage-backed per-row favorites, refreshed Vision/Generation/Edit badges.

describe('<ModelPicker> categorisation and pill filter (ninth ui-uplift cycle)', () => {
  beforeEach(() => {
    chainNodes.mockReset()
    nodeDetails.mockReset()
    fakeSession = {
      warmRecord: { selectedOperatorId: 1n, selectedModelId: 'gpt-text', autoMode: false },
      setSelectedModel: vi.fn(),
    }
    try {
      window.localStorage.removeItem(FAVORITES_STORAGE_KEY)
    } catch {
      // jsdom-only; safe to ignore in environments without localStorage.
    }
  })

  afterEach(() => {
    cleanup()
    try {
      window.localStorage.removeItem(FAVORITES_STORAGE_KEY)
    } catch {
      // ignore
    }
    vi.restoreAllMocks()
  })

  function mixedCatalog() {
    const op = makeOperator(1n, 'http://op.example')
    chainNodes.mockResolvedValue([op])
    nodeDetails.mockResolvedValue(
      aggregate([
        ['gpt-text', { inputUsdPer1m: 1.0, outputUsdPer1m: 2.0 }],
        // Vision-capable text model — Text bucket, Vision badge.
        [
          'gpt-vision',
          {
            inputModalities: ['text', 'image'],
            outputModalities: ['text'],
            inputUsdPer1m: 1.5,
            outputUsdPer1m: 3.0,
          },
        ],
        // Generation-only image model.
        [
          'img-gen',
          {
            inputModalities: ['text'],
            outputModalities: ['image'],
            inputUsdPer1m: 2.0,
            outputUsdPer1m: 4.0,
            imageRateMicroUsdc: 100000,
            servesImageGen: true,
          },
        ],
        // Generation + edit image model.
        [
          'img-edit',
          {
            inputModalities: ['text', 'image'],
            outputModalities: ['image'],
            inputUsdPer1m: 3.0,
            outputUsdPer1m: 6.0,
            imageRateMicroUsdc: 100000,
            servesImageGen: true,
            imageEditRateMicroUsdc: 100000,
            servesImageEdit: true,
          },
        ],
      ]),
    )
  }

  it('default view shows Text section first then Image section with counts and Auto pinned on top', async () => {
    mixedCatalog()

    render(
      <Wrapper>
        <ModelPicker />
      </Wrapper>,
    )
    const dialog = await openDialog()
    await within(dialog).findAllByTestId('model-picker-row')

    const headers = within(dialog).getAllByTestId('model-picker-section-header')
    expect(headers).toHaveLength(2)
    expect(headers[0].dataset.section).toBe('text')
    expect(headers[1].dataset.section).toBe('image')
    expect(within(headers[0]).getByTestId('model-picker-section-count').textContent).toContain('2')
    expect(within(headers[1]).getByTestId('model-picker-section-count').textContent).toContain('2')

    // Auto row precedes both section headers and all model rows.
    const list = within(dialog).getByTestId('model-picker-list')
    const orderedFirst = list.querySelector(
      '[data-testid="model-picker-auto-row"], [data-testid="model-picker-section-header"], [data-testid="model-picker-row"]',
    )
    expect(orderedFirst?.getAttribute('data-testid')).toBe('model-picker-auto-row')
  })

  it('Text pill collapses to text-only with Auto pinned; clicking the active pill returns to default', async () => {
    mixedCatalog()

    render(
      <Wrapper>
        <ModelPicker />
      </Wrapper>,
    )
    await openDialog()
    await screen.findAllByTestId('model-picker-row')

    const textPill = screen.getByTestId('model-picker-pill-text')
    await act(async () => {
      fireEvent.click(textPill)
    })

    // The filtered view keeps its own section label (`TEXT · n`: counts
    // always included).
    const filteredHeaders = screen.getAllByTestId('model-picker-section-header')
    expect(filteredHeaders).toHaveLength(1)
    expect(filteredHeaders[0].dataset.section).toBe('text')
    expect(screen.getByTestId('model-picker-auto-row')).toBeTruthy()
    const visible = screen.getAllByTestId('model-picker-row').map((r) => r.dataset.modelId)
    expect(visible.sort()).toEqual(['gpt-text', 'gpt-vision'])

    // Clicking the active pill returns to the default view.
    await act(async () => {
      fireEvent.click(textPill)
    })
    expect(screen.getAllByTestId('model-picker-section-header')).toHaveLength(2)
  })

  it('Image pill collapses to image-only with Auto pinned', async () => {
    mixedCatalog()

    render(
      <Wrapper>
        <ModelPicker />
      </Wrapper>,
    )
    await openDialog()
    await screen.findAllByTestId('model-picker-row')

    await act(async () => {
      fireEvent.click(screen.getByTestId('model-picker-pill-image'))
    })
    const filteredHeaders = screen.getAllByTestId('model-picker-section-header')
    expect(filteredHeaders).toHaveLength(1)
    expect(filteredHeaders[0].dataset.section).toBe('image')
    expect(screen.getByTestId('model-picker-auto-row')).toBeTruthy()
    const visible = screen.getAllByTestId('model-picker-row').map((r) => r.dataset.modelId)
    expect(visible.sort()).toEqual(['img-edit', 'img-gen'])
  })

  it('Favorites pill with no favorites renders empty-state hint and no Auto row', async () => {
    mixedCatalog()

    render(
      <Wrapper>
        <ModelPicker />
      </Wrapper>,
    )
    await openDialog()
    await screen.findAllByTestId('model-picker-row')

    await act(async () => {
      fireEvent.click(screen.getByTestId('model-picker-pill-favorites'))
    })

    expect(screen.queryByTestId('model-picker-auto-row')).toBeNull()
    expect(screen.queryAllByTestId('model-picker-row')).toHaveLength(0)
    const hint = screen.getByTestId('model-picker-favorites-empty')
    expect(hint.textContent).toMatch(/Nothing starred yet/)
  })

  it('Auto row disappears whenever the search input is non-empty (including typing "auto")', async () => {
    mixedCatalog()

    render(
      <Wrapper>
        <ModelPicker />
      </Wrapper>,
    )
    await openDialog()
    await screen.findAllByTestId('model-picker-row')

    const search = screen.getByTestId('model-picker-search') as HTMLInputElement

    fireEvent.change(search, { target: { value: 'gpt' } })
    expect(screen.queryByTestId('model-picker-auto-row')).toBeNull()

    // Old carve-out is retired: typing "auto" no longer surfaces the row.
    fireEvent.change(search, { target: { value: 'auto' } })
    expect(screen.queryByTestId('model-picker-auto-row')).toBeNull()

    // Clearing returns Auto to the default view.
    fireEvent.change(search, { target: { value: '' } })
    expect(screen.getByTestId('model-picker-auto-row')).toBeTruthy()
  })

  it('Auto row stays hidden in Favorites view regardless of search state', async () => {
    mixedCatalog()
    render(
      <Wrapper>
        <ModelPicker />
      </Wrapper>,
    )
    await openDialog()
    await screen.findAllByTestId('model-picker-row')
    await act(async () => {
      fireEvent.click(screen.getByTestId('model-picker-pill-favorites'))
    })
    const search = screen.getByTestId('model-picker-search') as HTMLInputElement
    fireEvent.change(search, { target: { value: 'gpt' } })
    expect(screen.queryByTestId('model-picker-auto-row')).toBeNull()
  })
})

describe('<ModelPicker> family filter', () => {
  beforeEach(() => {
    chainNodes.mockReset()
    nodeDetails.mockReset()
    fakeSession = {
      warmRecord: { selectedOperatorId: null, selectedModelId: null },
      setSelectedModel: vi.fn(),
    }
    try {
      window.localStorage.removeItem(FAVORITES_STORAGE_KEY)
    } catch {
      // jsdom-only; safe to ignore.
    }
  })

  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
  })

  // Model ids chosen so `familyForModelId` spans several families AND a
  // single family (Anthropic) straddles both the Text and Image buckets, so
  // the family filter and the modality pill can be shown to compose
  // independently. Prices ascend in the intended display order.
  function familyCatalog() {
    const op = makeOperator(1n, 'http://op.example')
    chainNodes.mockResolvedValue([op])
    nodeDetails.mockResolvedValue(
      aggregate([
        ['claude-sonnet-5', { inputUsdPer1m: 1.0, outputUsdPer1m: 2.0 }],
        ['gpt-4o', { inputUsdPer1m: 1.5, outputUsdPer1m: 3.0 }],
        ['qwen3-235b', { inputUsdPer1m: 2.0, outputUsdPer1m: 4.0 }],
        // Anthropic, but image-output → lands in the Image bucket. The
        // `/claude/` rule wins over `image`, proving family ≠ modality.
        [
          'claude-image-gen',
          {
            inputModalities: ['text'],
            outputModalities: ['image'],
            inputUsdPer1m: 3.0,
            outputUsdPer1m: 6.0,
            imageRateMicroUsdc: 100000,
            servesImageGen: true,
          },
        ],
      ]),
    )
  }

  /** Open the family dropdown and pick the radio item whose label matches. */
  async function chooseFamily(label: string | RegExp) {
    const trigger = screen.getByTestId('model-picker-family-select')
    await act(async () => {
      fireEvent.pointerDown(trigger, { button: 0 })
      fireEvent.click(trigger)
    })
    const item = await screen.findByRole('menuitemradio', { name: label })
    await act(async () => {
      fireEvent.click(item)
    })
  }

  function visibleModelIds(): string[] {
    return screen
      .getAllByTestId('model-picker-row')
      .map((r) => r.dataset.modelId ?? '')
      .sort()
  }

  it('narrows the list to a single family and restores on "All families"', async () => {
    familyCatalog()
    render(
      <Wrapper>
        <ModelPicker />
      </Wrapper>,
    )
    await openDialog()
    await screen.findAllByTestId('model-picker-row')

    // Baseline: all four models across Text + Image.
    expect(visibleModelIds()).toEqual([
      'claude-image-gen',
      'claude-sonnet-5',
      'gpt-4o',
      'qwen3-235b',
    ])

    await chooseFamily('Anthropic')
    // Only the two Anthropic models survive — one Text, one Image.
    expect(visibleModelIds()).toEqual(['claude-image-gen', 'claude-sonnet-5'])
    const sections = screen.getAllByTestId('model-picker-section-header')
    expect(sections.map((s) => s.dataset.section).sort()).toEqual(['image', 'text'])

    await chooseFamily('All families')
    expect(visibleModelIds()).toEqual([
      'claude-image-gen',
      'claude-sonnet-5',
      'gpt-4o',
      'qwen3-235b',
    ])
  })

  it('composes with a modality pill', async () => {
    familyCatalog()
    render(
      <Wrapper>
        <ModelPicker />
      </Wrapper>,
    )
    await openDialog()
    await screen.findAllByTestId('model-picker-row')

    await chooseFamily('Anthropic')
    await act(async () => {
      fireEvent.click(screen.getByTestId('model-picker-pill-image'))
    })
    // Anthropic ∩ Image → just the image-output Claude model.
    expect(visibleModelIds()).toEqual(['claude-image-gen'])
  })

  it('shows the no-matches notice when the family has no rows in the active pill', async () => {
    familyCatalog()
    render(
      <Wrapper>
        <ModelPicker />
      </Wrapper>,
    )
    await openDialog()
    await screen.findAllByTestId('model-picker-row')

    // OpenAI has only a text model; the Image pill empties the view.
    await chooseFamily('OpenAI')
    await act(async () => {
      fireEvent.click(screen.getByTestId('model-picker-pill-image'))
    })
    expect(screen.queryAllByTestId('model-picker-row')).toHaveLength(0)
    const notice = screen.getByTestId('model-picker-no-matches')
    expect(notice.textContent).toMatch(/No OpenAI models/)
  })

  it('resets the family filter when the picker is closed and reopened', async () => {
    familyCatalog()
    render(
      <Wrapper>
        <ModelPicker />
      </Wrapper>,
    )
    await openDialog()
    await screen.findAllByTestId('model-picker-row')

    await chooseFamily('Qwen')
    expect(visibleModelIds()).toEqual(['qwen3-235b'])

    // Escape dismisses via the same closePicker seam that clears filters.
    await act(async () => {
      fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' })
    })
    await waitFor(() => expect(screen.queryByTestId('model-picker-dialog')).toBeNull())

    await openDialog()
    await screen.findAllByTestId('model-picker-row')
    expect(visibleModelIds()).toEqual([
      'claude-image-gen',
      'claude-sonnet-5',
      'gpt-4o',
      'qwen3-235b',
    ])
  })
})

describe('<ModelPicker> favorites toggle + persistence', () => {
  beforeEach(() => {
    chainNodes.mockReset()
    nodeDetails.mockReset()
    fakeSession = {
      warmRecord: { selectedOperatorId: 1n, selectedModelId: 'gpt-text', autoMode: false },
      setSelectedModel: vi.fn(),
    }
    try {
      window.localStorage.removeItem(FAVORITES_STORAGE_KEY)
    } catch {
      // ignore
    }
  })

  afterEach(() => {
    cleanup()
    try {
      window.localStorage.removeItem(FAVORITES_STORAGE_KEY)
    } catch {
      // ignore
    }
    vi.restoreAllMocks()
  })

  function smallCatalog() {
    const op = makeOperator(1n, 'http://op.example')
    chainNodes.mockResolvedValue([op])
    nodeDetails.mockResolvedValue(
      aggregate([
        ['gpt-text', { inputUsdPer1m: 1.0, outputUsdPer1m: 2.0 }],
        [
          'img-gen',
          {
            outputModalities: ['image'],
            inputUsdPer1m: 2.0,
            outputUsdPer1m: 4.0,
            imageRateMicroUsdc: 100000,
            servesImageGen: true,
          },
        ],
      ]),
    )
  }

  /** Open the flyout for a row and return its favorite star — the
   *  star's only home post-redesign is the detail surface. */
  async function starForRow(modelId: string) {
    const rows = await screen.findAllByTestId('model-picker-row')
    const row = rows.find((r) => r.dataset.modelId === modelId)!
    armFlyoutHover(row)
    fireEvent.mouseEnter(row)
    const card = await screen.findByTestId('model-picker-flyout', undefined, { timeout: 2000 })
    return within(card).getByTestId('model-picker-row-favorite-toggle')
  }

  it('clicking the star in the flyout toggles favorited state without selecting the row', async () => {
    smallCatalog()
    render(
      <Wrapper>
        <ModelPicker />
      </Wrapper>,
    )
    await openDialog()
    const star = await starForRow('gpt-text')
    expect(star.dataset.favorited).toBe('false')

    await act(async () => {
      fireEvent.click(star)
    })
    // Star clicks never commit a selection.
    expect(fakeSession.setSelectedModel).not.toHaveBeenCalled()
    expect(star.dataset.favorited).toBe('true')

    // localStorage shape: JSON string[] of model ids under the v1 key.
    const persisted = JSON.parse(window.localStorage.getItem(FAVORITES_STORAGE_KEY) ?? '[]')
    expect(persisted).toEqual(['gpt-text'])

    // Unstar toggles back off and removes the row from the persisted list.
    await act(async () => {
      fireEvent.click(star)
    })
    expect(star.dataset.favorited).toBe('false')
    const afterRemove = JSON.parse(window.localStorage.getItem(FAVORITES_STORAGE_KEY) ?? '[]')
    expect(afterRemove).toEqual([])
  })

  it('Favorites pill view shows starred models and falls back to empty-state when unstarred', async () => {
    smallCatalog()
    render(
      <Wrapper>
        <ModelPicker />
      </Wrapper>,
    )
    await openDialog()
    const star = await starForRow('img-gen')
    await act(async () => {
      fireEvent.click(star)
    })

    await act(async () => {
      fireEvent.click(screen.getByTestId('model-picker-pill-favorites'))
    })
    const filtered = screen.getAllByTestId('model-picker-row')
    expect(filtered.map((r) => r.dataset.modelId)).toEqual(['img-gen'])

    // Unstar from inside the Favorites view (via the row's flyout)
    // returns the list to empty-state.
    const filteredStar = await starForRow('img-gen')
    await act(async () => {
      fireEvent.click(filteredStar)
    })
    expect(screen.queryAllByTestId('model-picker-row')).toHaveLength(0)
    expect(screen.getByTestId('model-picker-favorites-empty')).toBeTruthy()
  })

  it('favorites persist across an unmount/remount via localStorage', async () => {
    smallCatalog()
    window.localStorage.setItem(FAVORITES_STORAGE_KEY, JSON.stringify(['gpt-text']))

    render(
      <Wrapper>
        <ModelPicker />
      </Wrapper>,
    )
    await openDialog()
    const star = await starForRow('gpt-text')
    expect(star.dataset.favorited).toBe('true')
  })
})

// Post-redesign rows are a single line: family tile · mono id · rate.
// Every badge (modality, caps, tags) moved to the detail surface as
// chips — derivation coverage lives in model-detail.test.tsx; this
// describe pins the rows-stay-clean contract.
describe('<ModelPicker> one-line rows (badges retired)', () => {
  beforeEach(() => {
    chainNodes.mockReset()
    nodeDetails.mockReset()
    fakeSession = {
      warmRecord: { selectedOperatorId: null, selectedModelId: null },
      setSelectedModel: vi.fn(),
    }
    try {
      window.localStorage.removeItem(FAVORITES_STORAGE_KEY)
    } catch {
      // ignore
    }
  })

  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
  })

  it('rows render the family tile + id + rate and no badge stack, even for fully-loaded ModelInfo', async () => {
    const op = makeOperator(1n, 'http://op.example')
    chainNodes.mockResolvedValue([op])
    nodeDetails.mockResolvedValue(
      aggregate([
        [
          'glm-loaded',
          {
            inputModalities: ['text', 'image'],
            outputModalities: ['text'],
            inputUsdPer1m: 1.0,
            outputUsdPer1m: 2.0,
            contextWindow: 128000,
            imageToolRateMicroUsdc: 100000,
            reasoning: { supported: true },
            toolUse: true,
            tags: ['nsfw', 'code'],
          },
        ],
      ]),
    )

    render(
      <Wrapper>
        <ModelPicker />
      </Wrapper>,
    )
    await openDialog()
    const row = await screen.findByTestId('model-picker-row')

    expect(within(row).getByTestId('model-family-tile').dataset.family).toBe('zai')
    expect(within(row).getByTestId('model-picker-row-id').textContent).toBe('glm-loaded')
    expect(within(row).getByTestId('model-picker-row-rate')).toBeTruthy()
    // The badge stack is retired from rows.
    expect(within(row).queryByTestId('model-picker-row-modality')).toBeNull()
    expect(within(row).queryByTestId('model-picker-row-cap')).toBeNull()
    expect(within(row).queryByTestId('model-picker-row-tag')).toBeNull()
    expect(within(row).queryByTestId('model-picker-row-ctx')).toBeNull()
    // ...and so is the on-row favorite star (it lives in the detail surface).
    expect(within(row).queryByTestId('model-picker-row-favorite-toggle')).toBeNull()
  })

  it('vision-capable text model stays in the Text section', async () => {
    const op = makeOperator(1n, 'http://op.example')
    chainNodes.mockResolvedValue([op])
    nodeDetails.mockResolvedValue(
      aggregate([
        [
          'gpt-vision',
          {
            inputModalities: ['text', 'image'],
            outputModalities: ['text'],
            inputUsdPer1m: 1.0,
            outputUsdPer1m: 2.0,
          },
        ],
      ]),
    )

    render(
      <Wrapper>
        <ModelPicker />
      </Wrapper>,
    )
    await openDialog()
    await screen.findByTestId('model-picker-row')
    const headers = screen.getAllByTestId('model-picker-section-header')
    expect(headers.map((h) => h.dataset.section)).toEqual(['text'])
  })
})

// Additive-fee display: the
// picker row's rate cells gross operator-advertised rates up to
// payer-net so the projection-side surface lands on the same basis as
// the per-turn settled meter. The redesign retires the per-row split
// tooltip (and its dotted-underline affordance) entirely — the
// operator/protocol breakdown now lives only in the detail surface's
// fee table (covered by the flyout fee-table test above).
describe('<ModelPicker> additive-fee rate cells', () => {
  beforeEach(() => {
    chainNodes.mockReset()
    nodeDetails.mockReset()
    fakeSession = {
      warmRecord: { selectedOperatorId: null, selectedModelId: null },
      setSelectedModel: vi.fn(),
    }
  })

  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
  })

  it('shows operator-net cells while fee context is loading', async () => {
    fakeProtocolFeeBps = null
    const op = makeOperator(1n, 'http://op.example')
    chainNodes.mockResolvedValue([op])
    nodeDetails.mockResolvedValue(
      aggregate([['glm-4.6', { inputUsdPer1m: 1.5, outputUsdPer1m: 6.0 }]]),
    )

    render(
      <Wrapper>
        <ModelPicker />
      </Wrapper>,
    )
    await openDialog()
    const row = (await screen.findAllByTestId('model-picker-row'))[0]
    const rate = within(row).getByTestId('model-picker-row-rate')
    expect(rate.textContent).toBe('$1.50 · $6.00 /1M')
    expect(rate.dataset.rateTooltip).toBeUndefined()
  })

  it('grosses cells up to payer-net when fee context resolves — with no tooltip affordance', async () => {
    fakeProtocolFeeBps = 1000
    const op = makeOperator(1n, 'http://op.example')
    chainNodes.mockResolvedValue([op])
    nodeDetails.mockResolvedValue(
      aggregate([['glm-4.6', { inputUsdPer1m: 1.5, outputUsdPer1m: 6.0 }]]),
    )

    render(
      <Wrapper>
        <ModelPicker />
      </Wrapper>,
    )
    await openDialog()
    const row = (await screen.findAllByTestId('model-picker-row'))[0]
    const rate = within(row).getByTestId('model-picker-row-rate')
    // 10% fee, no discount → 1.50 × 1.10 = 1.65; 6.00 × 1.10 = 6.60.
    expect(rate.textContent).toBe('$1.65 · $6.60 /1M')
    // The tooltip affordance is retired — the fee split lives in the
    // detail surface's fee table only.
    expect(rate.dataset.rateTooltip).toBeUndefined()
  })
})

// A model served by both attested and unattested nodes is TWO rows: the badged
// one, then the plain one. The badge is not decoration — picking that row pins
// the selection's routing to attested nodes, so these tests assert the badge and
// the commit together. Splitting them would let the visible half and the routing
// half drift, which is the one failure a payer cannot see.
describe('<ModelPicker> attested-node rows', () => {
  /** op1 runs confidential hardware this browser attested, op2 does not.
   *  `shared` is served by both (the split case), `tee-only` by op1 alone,
   *  `plain-only` by op2 alone. */
  function mixedFleet(): void {
    const tee = fakeTeeStatus()
    chainNodes.mockResolvedValue([
      makeOperator(1n, 'http://tee.example'),
      makeOperator(2n, 'http://plain.example'),
    ])
    nodeDetails.mockImplementation(async (baseUrl: string) =>
      baseUrl === 'http://tee.example'
        ? {
            ...aggregate([
              ['shared', { inputUsdPer1m: 9, outputUsdPer1m: 9 }],
              ['tee-only', { inputUsdPer1m: 1, outputUsdPer1m: 1 }],
            ]),
            tee,
          }
        : aggregate([
            // Cheaper, so the PLAIN row's default operator is op2 — which is what
            // makes the two rows genuinely different routing targets rather than
            // the same one rendered twice.
            ['shared', { inputUsdPer1m: 1, outputUsdPer1m: 1 }],
            ['plain-only', { inputUsdPer1m: 1, outputUsdPer1m: 1 }],
          ]),
    )
  }

  async function rowsById(dialog: HTMLElement, modelId: string): Promise<HTMLElement[]> {
    const rows = await within(dialog).findAllByTestId('model-picker-row')
    return rows.filter((r) => r.dataset.modelId === modelId)
  }

  beforeEach(() => {
    chainNodes.mockReset()
    nodeDetails.mockReset()
    fakeSession = {
      warmRecord: { selectedOperatorId: null, selectedModelId: null },
      setSelectedModel: vi.fn(),
    }
  })

  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
  })

  it('splits a model served by both kinds of node into two adjacent rows, badged first', async () => {
    mixedFleet()
    render(
      <Wrapper>
        <ModelPicker />
      </Wrapper>,
    )
    const dialog = await openDialog()
    const pair = await waitFor(async () => {
      const hits = await rowsById(dialog, 'shared')
      expect(hits).toHaveLength(2)
      return hits
    })

    // Badged first, and ONLY the first is badged. Asserting both halves: a badge
    // on both rows would make the split meaningless, and a badge on neither
    // would leave the user unable to tell which row pins.
    expect(pair[0].dataset.teeAttested).toBe('true')
    expect(pair[1].dataset.teeAttested).toBeUndefined()
    expect(within(pair[0]).getByTestId('model-picker-row-tee-attested').textContent).toContain(
      'attested',
    )
    expect(within(pair[1]).queryByTestId('model-picker-row-tee-attested')).toBeNull()

    // Adjacent in the rendered list, not merely both present — the whole point is
    // that the reader sees them as one model's two options.
    const all = await within(dialog).findAllByTestId('model-picker-row')
    expect(all.indexOf(pair[1])).toBe(all.indexOf(pair[0]) + 1)

    // Different routing targets: the badged row defaults to the attested (dearer)
    // operator, the plain row to the cheaper unattested one.
    expect(pair[0].dataset.operatorId).toBe('1')
    expect(pair[1].dataset.operatorId).toBe('2')
  })

  // Decision: split ONLY when the model has both kinds of node. An all-attested
  // model is one badged row, not a row and an identical copy of it.
  it('renders an all-attested model as a single badged row', async () => {
    mixedFleet()
    render(
      <Wrapper>
        <ModelPicker />
      </Wrapper>,
    )
    const dialog = await openDialog()
    const rows = await waitFor(async () => {
      const hits = await rowsById(dialog, 'tee-only')
      expect(hits).toHaveLength(1)
      return hits
    })
    expect(rows[0].dataset.teeAttested).toBe('true')
    expect(within(rows[0]).getByTestId('model-picker-row-tee-attested')).toBeTruthy()
  })

  it('renders an all-unattested model as a single unbadged row', async () => {
    mixedFleet()
    render(
      <Wrapper>
        <ModelPicker />
      </Wrapper>,
    )
    const dialog = await openDialog()
    const rows = await waitFor(async () => {
      const hits = await rowsById(dialog, 'plain-only')
      expect(hits).toHaveLength(1)
      return hits
    })
    expect(rows[0].dataset.teeAttested).toBeUndefined()
    expect(within(rows[0]).queryByTestId('model-picker-row-tee-attested')).toBeNull()
  })

  // THE COMMIT. The badge promises attested routing; the pin is the only thing
  // that keeps that promise when an unattested node joins the fleet tomorrow. If
  // this assertion goes, the badge is decoration.
  it('commits the pin from the badged row and no pin from the plain one', async () => {
    mixedFleet()
    render(
      <Wrapper>
        <ModelPicker />
      </Wrapper>,
    )
    let dialog = await openDialog()
    let pair = await waitFor(async () => {
      const hits = await rowsById(dialog, 'shared')
      expect(hits).toHaveLength(2)
      return hits
    })
    fireEvent.click(pair[0])
    expect(fakeSession.setSelectedModel).toHaveBeenCalledWith({
      operatorId: 1n,
      modelId: 'shared',
      autoMode: false,
      requireTee: true,
    })

    fakeSession.setSelectedModel.mockClear()
    dialog = await openDialog()
    pair = await waitFor(async () => {
      const hits = await rowsById(dialog, 'shared')
      expect(hits).toHaveLength(2)
      return hits
    })
    fireEvent.click(pair[1])
    expect(fakeSession.setSelectedModel).toHaveBeenCalledWith({
      operatorId: 2n,
      modelId: 'shared',
      autoMode: false,
      requireTee: false,
    })
  })

  // EXACTLY ONE CHECKMARK. Both twins contain the selected operator whenever it is
  // the attested one, and `rowIsSelected` cannot tell them apart (nor should it —
  // selection identity is an operator/model question). The pin is the
  // discriminator, and getting this wrong shows the user two selected rows or
  // none.
  it('checks the plain twin for an unpinned selection', async () => {
    mixedFleet()
    fakeSession = {
      warmRecord: { selectedOperatorId: 1n, selectedModelId: 'shared' },
      setSelectedModel: vi.fn(),
    }
    render(
      <Wrapper>
        <ModelPicker />
      </Wrapper>,
    )
    const dialog = await openDialog()
    const pair = await waitFor(async () => {
      const hits = await rowsById(dialog, 'shared')
      expect(hits).toHaveLength(2)
      return hits
    })
    expect(pair.map((r) => r.getAttribute('aria-selected'))).toEqual(['false', 'true'])
  })

  it('checks the badged twin for a pinned selection', async () => {
    mixedFleet()
    fakeSession = {
      warmRecord: {
        selectedOperatorId: 1n,
        selectedModelId: 'shared',
        selectedRequireTee: true,
      },
      setSelectedModel: vi.fn(),
    }
    render(
      <Wrapper>
        <ModelPicker />
      </Wrapper>,
    )
    const dialog = await openDialog()
    const pair = await waitFor(async () => {
      const hits = await rowsById(dialog, 'shared')
      expect(hits).toHaveLength(2)
      return hits
    })
    expect(pair.map((r) => r.getAttribute('aria-selected'))).toEqual(['true', 'false'])
  })

  // The all-attested single row is the case a naive `teeAttestedOnly === pin`
  // equality gets wrong: there is no unbadged twin to check, so an unpinned
  // selection of it would render with nothing selected — reading as "your model
  // is gone" while it sits on screen.
  it('still checks a single badged row for an unpinned selection', async () => {
    mixedFleet()
    fakeSession = {
      warmRecord: { selectedOperatorId: 1n, selectedModelId: 'tee-only' },
      setSelectedModel: vi.fn(),
    }
    render(
      <Wrapper>
        <ModelPicker />
      </Wrapper>,
    )
    const dialog = await openDialog()
    const row = await waitFor(async () => {
      const hits = await rowsById(dialog, 'tee-only')
      expect(hits).toHaveLength(1)
      return hits[0]
    })
    expect(row.getAttribute('aria-selected')).toBe('true')
  })

  // The global preference is the "always" form of the same constraint: every row
  // is the attested variant, badged, and there are no twins to choose between.
  it('renders badged rows with no twins when the global preference is on', async () => {
    mixedFleet()
    setRequireTee(true)
    render(
      <Wrapper>
        <ModelPicker />
      </Wrapper>,
    )
    const dialog = await openDialog()
    await waitFor(async () => {
      const rows = await within(dialog).findAllByTestId('model-picker-row')
      // Only op1's models survive the filter, one row each, every one badged.
      expect(rows.map((r) => r.dataset.modelId).sort()).toEqual(['shared', 'tee-only'])
      expect(rows.every((r) => r.dataset.teeAttested === 'true')).toBe(true)
    })
    setRequireTee(false)
  })
})

// The retention panel's node-side sentence answers "does this node log your
// prompt on the way past". That is an ATTESTATION question, and this browser has
// a verdict for it — so the panel must state what it knows rather than offer a
// hypothetical about trusted execution environments in general.
describe('<ModelPicker> retention node-side copy follows the verdict, not the tier', () => {
  async function nodeSideFor(retention: string, tee: TEEStatus): Promise<string> {
    chainNodes.mockResolvedValue([makeOperator(1n, 'http://tee.example')])
    nodeDetails.mockImplementation(async () => ({
      ...aggregate([['m', { inputUsdPer1m: 1, outputUsdPer1m: 1, retention }]]),
      tee,
    }))
    fetchModelDeepDetails.mockResolvedValue(null)
    render(
      <Wrapper>
        <ModelPicker />
      </Wrapper>,
    )
    const dialog = await openDialog()
    const row = await within(dialog).findByTestId('model-picker-row')
    armFlyoutHover(row)
    fireEvent.mouseEnter(row)
    const card = await screen.findByTestId('model-picker-flyout', undefined, { timeout: 2000 })
    const badge = await waitFor(() =>
      within(card).getByTestId('model-picker-detail-operator-retention'),
    )
    fireEvent.pointerEnter(badge)
    const detail = await screen.findByTestId(
      'model-picker-detail-operator-retention-detail',
      undefined,
      { timeout: 2000 },
    )
    return within(detail).getByTestId('model-picker-detail-retention-nodeside').textContent ?? ''
  }

  beforeEach(() => {
    chainNodes.mockReset()
    nodeDetails.mockReset()
    fakeSession = {
      warmRecord: { selectedOperatorId: null, selectedModelId: null },
      setSelectedModel: vi.fn(),
    }
  })

  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
  })

  // THE REGRESSION. `upstream_confirmed` is not the TEE tier — this node serves a
  // hosted provider — so tier-derived copy told a VERIFIED trusted execution
  // environment that "only a trusted execution environment turns that into
  // evidence". The component has to derive the node-side sentence independently
  // of the tier, and only a rendered card can show that it does.
  it('says the node cannot log the prompt when attested on a non-TEE tier', async () => {
    const nodeside = await nodeSideFor('upstream_confirmed', fakeTeeStatus())
    expect(nodeside).toContain('verified by this browser')
    expect(nodeside).toContain('cannot log your prompt')
    expect(nodeside).not.toContain('operator’s commitment')
  })

  // Same tier, no verdict: the caveat comes back, and it names WHICH of the two
  // unverified situations this is — an advertisement nothing has checked, not an
  // absent one. `fetch_failed` is the registry's "could not check": the node
  // advertised a TEE and no verdict came of it.
  it('names the unchecked advertisement when the same node is not attested', async () => {
    const nodeside = await nodeSideFor(
      'upstream_confirmed',
      fakeTeeStatus({
        verified: false,
        failureTag: 'fetch_failed',
        osImageChecked: false,
        composeReleaseChecked: false,
      }),
    )
    expect(nodeside).toContain('has not verified')
    expect(nodeside).toContain('operator’s commitment')
    expect(nodeside).not.toContain('cannot log your prompt')
  })

  // A refusal is still an advertisement: the node claimed a TEE and its
  // evidence failed, which must not read as a node that never claimed one.
  it('names the advertisement, not its absence, when the verdict refused it', async () => {
    const nodeside = await nodeSideFor(
      'upstream_confirmed',
      fakeTeeStatus({
        verified: false,
        failureTag: 'measurement_mismatch',
        osImageChecked: false,
        composeReleaseChecked: false,
      }),
    )
    expect(nodeside).toContain('has not verified')
    expect(nodeside).not.toContain('does not advertise')
    expect(nodeside).not.toContain('cannot log your prompt')
  })
})

// The unit tests prove the rule (`effectiveRetentionTier`, `teeUpstreamAppraised`);
// this proves the BADGE is wired to it. SPEC § 3c: `upstream_attested` shows only
// on a verdict that appraised the upstream and names no carve-out.
describe('<ModelPicker> upstream_attested renders only on the verdict', () => {
  async function badgeFor(tee: TEEStatus): Promise<HTMLElement> {
    chainNodes.mockResolvedValue([makeOperator(1n, 'http://tee.example')])
    nodeDetails.mockImplementation(async () => ({
      ...aggregate([
        ['m', { inputUsdPer1m: 1, outputUsdPer1m: 1, retention: 'upstream_attested' }],
      ]),
      tee,
    }))
    fetchModelDeepDetails.mockResolvedValue(null)
    render(
      <Wrapper>
        <ModelPicker />
      </Wrapper>,
    )
    const dialog = await openDialog()
    const row = await within(dialog).findByTestId('model-picker-row')
    armFlyoutHover(row)
    fireEvent.mouseEnter(row)
    const card = await screen.findByTestId('model-picker-flyout', undefined, { timeout: 2000 })
    return waitFor(() => within(card).getByTestId('model-picker-detail-operator-retention'))
  }

  beforeEach(() => {
    chainNodes.mockReset()
    nodeDetails.mockReset()
    fakeSession = {
      warmRecord: { selectedOperatorId: null, selectedModelId: null },
      setSelectedModel: vi.fn(),
    }
  })

  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
  })

  it('shows the tier for an attested node whose verdict appraised its upstream', async () => {
    const badge = await badgeFor(fakeTeeStatus({ upstreamAppraised: true }))
    expect(badge.dataset.tier).toBe('upstream_attested')
    expect(badge.dataset.tone).toBe('mechanism')
    expect(badge.getAttribute('aria-label')).toBe('Upstream enclave checked')
  })

  it('says which enclave was checked when the verdict shows it runs the model', async () => {
    const badge = await badgeFor(
      fakeTeeStatus({ upstreamAppraised: true, sealedToModelEnclaves: true }),
    )
    expect(badge.dataset.tier).toBe('upstream_attested')
    expect(badge.getAttribute('aria-label')).toBe('Model enclave checked')
  })

  it('shows the unstated chip for an attested node with no appraisal', async () => {
    const badge = await badgeFor(fakeTeeStatus())
    expect(badge.dataset.tone).toBe('unstated')
    expect(document.querySelector('[data-tier]')).toBeNull()
  })

  it('shows the unstated chip when the node names a carve-out', async () => {
    const badge = await badgeFor(
      fakeTeeStatus({
        upstreamAppraised: true,
        upstreamCarveOuts: ['root_backdoor_env:DSTACK_ROOT_PUBLIC_KEY'],
      }),
    )
    expect(badge.dataset.tone).toBe('unstated')
    expect(document.querySelector('[data-tier]')).toBeNull()
  })
})
