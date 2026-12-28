/* @vitest-environment jsdom */
import { useReducer } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import type { TEEStatus } from '@txnlab/zerosignal'
import { PROTO_VERSION, protoVersionCompatible } from '@txnlab/zs-proto/wire'

import {
  compareUniqueModelRows,
  pickColdStartDefault,
  representativeRowFor,
  rowServesWireId,
  uniqueModelRowVariants,
  uniqueModelsFromCatalog,
  useOperatorCatalog,
  selectedOperatorAwaitingTeeVerdict,
  selectedOperatorIsAttestedForDisplay,
  useSelectedModel,
  useSelectedOperator,
  useSetSelectedModel,
  type CatalogRow,
} from './catalog.ts'
import type { RoutableNode } from '../algorand/operators.ts'
import { DISCOVERY_SETTINGS } from './discovery.ts'
import { favoriteOperatorRefs, setAllowStaging, setRequireTee } from './routing-prefs.ts'
import { catalogRowToSelectionOperator } from './selection-adapter.ts'
import {
  __reloadTeeAttestationForTests,
  __resetTeeAttestationForTests,
  PERSIST_KEY_FOR_TESTS,
  recordTeeVerdicts,
  teeAttestation,
  teeBindingFor,
} from './tee-attestation.ts'
import { modelInfoOffersImageTools } from '../stream/operator-details.ts'
import type { ZsBuiltinToolEntry, ModelInfo } from '../stream/operator-details.ts'
import { fakeOperator, fakeRows, fakeTeeStatus, seedDiscovery } from '../test/fake-discovery.ts'

// --- Mocks --------------------------------------------------------------

// Replace `useSession` with a tiny fake so the catalog hooks can read
// `warmRecord.selected{Operator,Model}Id` and call `setSelectedModel`
// without dragging the real SessionProvider (worker, IDB, activity
// tracker) in.
vi.mock('../auth/session-provider.tsx', () => {
  return {
    useSession: () => fakeSession,
  }
})

// --- Test helpers -------------------------------------------------------

interface FakeSession {
  warmRecord: {
    selectedOperatorId: bigint | null
    selectedModelId: string | null
    selectedRequireTee?: boolean
  } | null
  setSelectedModel: (args: { operatorId: bigint | null; modelId: string | null }) => Promise<void>
}

let fakeSession: FakeSession

function makeOperator(id: bigint, baseUrl: string, nodeId: bigint = 0n): RoutableNode {
  return {
    id,
    nodeId,
    ownerAddr: 'A'.padEnd(58, 'A'),
    signingAddr: 'B'.padEnd(58, 'B'),
    signingPubKey: new Uint8Array(32),
    nfdAppId: 0n,
    baseUrl,
  }
}

async function flush() {
  // Enough microtask turns for discovery's `ready` to settle and React to
  // re-render on the store change.
  await act(async () => {
    for (let i = 0; i < 8; i++) await Promise.resolve()
  })
}

// A node the registry has not tried yet this page load: a bare chain row, which
// carries no wire version because the node has said nothing yet.
const UNTRIED = {
  probed: undefined,
  reachable: false,
  lastRefreshAt: undefined,
  reachableAsOf: undefined,
  protoVersion: '',
} as const

// A node this cycle's probe reached and the node itself failed.
const PROBE_FAILED = { probed: true, reachable: false } as const

/** A refusal: a verdict that judged the node and did not pass it. */
function failedTee(failureTag = 'vendor_chain_invalid'): TEEStatus {
  return fakeTeeStatus({
    verified: false,
    failureTag,
    osImageChecked: false,
    composeReleaseChecked: false,
  })
}

/** Our own outage: a check that could not run, which judges nothing. */
function uncheckedTee(): TEEStatus {
  return fakeTeeStatus({
    verified: false,
    failureTag: 'collateral_unreachable',
    osImageChecked: false,
    composeReleaseChecked: false,
  })
}

// --- useOperatorCatalog -------------------------------------------------

describe('useOperatorCatalog', () => {
  beforeEach(() => {
    fakeSession = {
      warmRecord: { selectedOperatorId: null, selectedModelId: null },
      setSelectedModel: vi.fn(),
    }
  })

  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
  })

  function RowsProbe() {
    const cat = useOperatorCatalog()
    return (
      <div>
        <span data-testid="rows">{cat.rows.length}</span>
        {cat.rows.map((r) => (
          <span key={`${r.operator.id}/${r.operator.nodeId}`} data-testid={`row-${r.operator.id}`}>
            {`${r.reachability}|${r.models.join(',')}|${r.protoVersion ?? ''}`}
          </span>
        ))}
      </div>
    )
  }

  function FlagsProbe() {
    const cat = useOperatorCatalog()
    return (
      <span data-testid="flags">
        {`loading=${cat.isLoading} resolved=${cat.hasResolvedOnce} probing=${cat.isProbingOperators} ` +
          `balances=${cat.signerBalancesLive} rows=${cat.rows.length} error=${cat.error instanceof Error ? cat.error.message : String(cat.error)}`}
      </span>
    )
  }

  it('renders one row per published node, with its models and when it was last tried', async () => {
    seedDiscovery([
      fakeOperator({ id: 1, serves: ['m-a', 'm-b'] }),
      fakeOperator({ id: 2, serves: ['m-a'] }),
    ])

    function Probe() {
      const cat = useOperatorCatalog()
      return (
        <div>
          <span data-testid="rows">{cat.rows.length}</span>
          {cat.rows.map((r) => (
            <span key={String(r.operator.id)} data-testid={`row-${r.operator.id}`}>
              {`${r.reachability}|${r.models.join(',')}|${r.lastResolvedAt !== undefined}`}
            </span>
          ))}
        </div>
      )
    }

    render(<Probe />)

    await waitFor(() => expect(screen.getByTestId('rows').textContent).toBe('2'))
    expect(screen.getByTestId('row-1').textContent).toBe('ok|m-a,m-b|true')
    expect(screen.getByTestId('row-2').textContent).toBe('ok|m-a|true')
  })

  // Stale-selection detection waits on `hasResolvedOnce`, so a boot that is
  // still running must not read as resolved, and a published snapshot alone
  // (before boot has settled) must not either.
  it('reads as loading until boot settles, and resolved after it, fleet or not', async () => {
    const disc = seedDiscovery()
    render(<FlagsProbe />)
    expect(screen.getByTestId('flags').textContent).toBe(
      'loading=true resolved=false probing=false balances=false rows=0 error=undefined',
    )

    act(() => {
      disc.publish([fakeOperator({ id: 1, serves: ['m-a'] })])
    })
    expect(screen.getByTestId('flags').textContent).toBe(
      'loading=true resolved=false probing=false balances=true rows=1 error=undefined',
    )

    disc.settle()
    await waitFor(() =>
      expect(screen.getByTestId('flags').textContent).toBe(
        'loading=false resolved=true probing=false balances=true rows=1 error=undefined',
      ),
    )
  })

  it('surfaces why a boot found no fleet, as resolved with no rows', async () => {
    const disc = seedDiscovery()
    render(<FlagsProbe />)
    disc.fail(new Error('chain read failed'))
    await waitFor(() =>
      expect(screen.getByTestId('flags').textContent).toBe(
        'loading=false resolved=true probing=false balances=false rows=0 error=chain read failed',
      ),
    )
  })

  // Drives "loading more models…" and holds every staleness arm, so it has to
  // follow the rows rather than boot.
  it('reports probing while any node is untried, and stops once each has been tried', async () => {
    const disc = seedDiscovery([
      fakeOperator({ id: 1, serves: ['m-a'] }),
      fakeOperator({ id: 2, ...UNTRIED }),
    ])
    render(<FlagsProbe />)
    await waitFor(() =>
      expect(screen.getByTestId('flags').textContent).toBe(
        'loading=false resolved=true probing=true balances=true rows=2 error=undefined',
      ),
    )

    act(() => {
      disc.publish([
        fakeOperator({ id: 1, serves: ['m-a'] }),
        fakeOperator({ id: 2, ...PROBE_FAILED }),
      ])
    })
    expect(screen.getByTestId('flags').textContent).toBe(
      'loading=false resolved=true probing=false balances=true rows=2 error=undefined',
    )
  })

  // Discovery never tries a staging node the user hasn't allowed, so counting
  // it would leave the picker loading, and every staleness arm waiting, for good.
  it('does not wait on an untried staging node unless the user allows them', async () => {
    seedDiscovery([
      fakeOperator({ id: 1, serves: ['m-a'] }),
      fakeOperator({ id: 2, staging: true, ...UNTRIED }),
    ])
    render(<FlagsProbe />)
    await waitFor(() =>
      expect(screen.getByTestId('flags').textContent).toBe(
        'loading=false resolved=true probing=false balances=true rows=2 error=undefined',
      ),
    )

    act(() => setAllowStaging(true))
    expect(screen.getByTestId('flags').textContent).toContain('probing=true')
  })

  it("attaches each node's own signer reading to its row", async () => {
    seedDiscovery([
      fakeOperator({ id: 1, serves: ['m-a'], signerSpendableMicroAlgos: 1_000_000 }),
      fakeOperator({ id: 2, serves: ['m-a'] }),
    ])

    function Probe() {
      const cat = useOperatorCatalog()
      return (
        <div>
          {cat.rows.map((r) => (
            <span key={String(r.operator.id)} data-testid={`row-${r.operator.id}`}>
              {`${r.signerSpendableMicroAlgos ?? 'unread'}`}
            </span>
          ))}
        </div>
      )
    }

    render(<Probe />)

    await waitFor(() => expect(screen.getByTestId('row-1').textContent).toBe('1000000'))
    expect(screen.getByTestId('row-2').textContent).toBe('unread')
  })

  it("derives reachability='failing' when the node failed this cycle's probe", async () => {
    seedDiscovery([fakeOperator({ id: 1, ...PROBE_FAILED })])
    render(<RowsProbe />)
    await waitFor(() =>
      expect(screen.getByTestId('row-1').textContent).toBe(`failing||${PROTO_VERSION}`),
    )
  })

  it("derives reachability='incompatible' when the operator advertises a mismatching wire-protocol major", async () => {
    // The operator is reachable, but its proto_version major is
    // beyond what this client speaks — the picker must flip to
    // 'incompatible' (not 'failing') so the user sees the right
    // diagnostic. SPEC.md §3c "Protocol version negotiation".
    seedDiscovery([fakeOperator({ id: 1, protoVersion: '10.0' })])
    render(<RowsProbe />)
    await waitFor(() => expect(screen.getByTestId('row-1').textContent).toBe('incompatible||10.0'))
  })

  it('pins the protoVersionCompatible contract this catalog depends on (regression net for the proto bump)', () => {
    // The catalog reachability machine assumes:
    //   - matching majors → compatible
    //   - mismatching majors → incompatible
    //   - empty / undefined / null peer version → substituted with
    //     LEGACY_PROTO_VERSION ('1.0'), so incompatible against today's
    //     PROTO_VERSION ('9.0') build — the pre-9.0 fleet stops being routable
    //     at the v9 boundary (cached-token pricing: the ticket + receipt signing
    //     tags bumped v1→v2, so a pre-9.0 peer's sigs can neither be produced nor
    //     verified against us; major-mismatched peers are dropped at discovery).
    // Pin them here so a `@txnlab/zs-proto` bump that quietly
    // changes the predicate is caught locally instead of surfacing
    // as flaky reachability state in the picker.
    expect(protoVersionCompatible('9.0')).toBe(true)
    expect(protoVersionCompatible('9.5')).toBe(true)
    expect(protoVersionCompatible('8.0')).toBe(false)
    expect(protoVersionCompatible('8.1')).toBe(false)
    expect(protoVersionCompatible('7.0')).toBe(false)
    expect(protoVersionCompatible('6.0')).toBe(false)
    expect(protoVersionCompatible('5.0')).toBe(false)
    expect(protoVersionCompatible('4.0')).toBe(false)
    expect(protoVersionCompatible('3.0')).toBe(false)
    expect(protoVersionCompatible('2.0')).toBe(false)
    expect(protoVersionCompatible('1.0')).toBe(false)
    expect(protoVersionCompatible('10.0')).toBe(false)
    expect(protoVersionCompatible(undefined)).toBe(false)
    expect(protoVersionCompatible(null)).toBe(false)
    expect(protoVersionCompatible('')).toBe(false)
  })

  // Pre-bump nodes omit proto_version entirely. The registry refuses a node
  // that answered without one, since it can't serve the sealed-reserve / relay
  // path, so the picker must read it 'incompatible' rather than wave it
  // through as 'ok'.
  it('treats an answer with no proto_version as incompatible', async () => {
    seedDiscovery([fakeOperator({ id: 1, serves: ['m-a'], protoVersion: '' })])
    render(<RowsProbe />)
    await waitFor(() => expect(screen.getByTestId('row-1').textContent).toBe('incompatible|m-a|'))
  })

  it("derives reachability='failing' (not 'incompatible') for a node tried but never reached", async () => {
    // No probe has reached it, so it has said nothing about its wire version:
    // 'incompatible' would falsely claim a mismatch the node never answered
    // with.
    seedDiscovery([
      fakeOperator({
        id: 1,
        probed: undefined,
        reachable: false,
        reachableAsOf: undefined,
        protoVersion: '',
      }),
    ])
    render(<RowsProbe />)
    await waitFor(() => expect(screen.getByTestId('row-1').textContent).toBe('failing||'))
  })

  // What a node last served survives a probe that fails: a cycle that never
  // reached the node learns nothing, so the row reads as before; the node's
  // own failure reads 'failing' but keeps its models for dispatch to demote.
  for (const [what, over, want] of [
    ['a cycle that never reached it', { probed: undefined, reachable: false }, 'ok'],
    ['a probe the node itself failed', PROBE_FAILED, 'failing'],
  ] as const) {
    it(`keeps a node's models through ${what}, reading ${want}`, async () => {
      seedDiscovery([
        fakeOperator({ id: 1, serves: ['m-a'], ...over, reachableAsOf: Date.now() - 60_000 }),
      ])
      render(<RowsProbe />)
      await waitFor(() =>
        expect(screen.getByTestId('row-1').textContent).toBe(`${want}|m-a|${PROTO_VERSION}`),
      )
    })
  }

  // The window is the registry's, so the picker must age a silent node out on
  // the same instant the registry stops routing to it.
  it('reads a node unreached this cycle as ok only while its last answer is inside the carry window', () => {
    const now = 10_000_000_000
    const silent = (age: number) =>
      fakeRows(
        [
          fakeOperator(
            {
              id: 1,
              serves: ['m-a'],
              probed: undefined,
              reachable: false,
              lastRefreshAt: now - 1_000,
              reachableAsOf: now - age,
            },
            now,
          ),
        ],
        now,
      )[0]!.reachability
    expect(silent(DISCOVERY_SETTINGS.maxCarryAge - 1)).toBe('ok')
    expect(silent(DISCOVERY_SETTINGS.maxCarryAge)).toBe('failing')
  })

  // The registry publishes nothing while its chain read fails, and stops
  // routing to a carried node when its window closes all the same.
  it('ages a carried node out on time with no new snapshot, folding its verdict in once', () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    try {
      const now = Date.now()
      const tee = fakeTeeStatus()
      seedDiscovery([
        fakeOperator(
          {
            id: 1,
            serves: ['m-a'],
            probed: undefined,
            reachable: false,
            lastRefreshAt: now - 1_000,
            reachableAsOf: now - DISCOVERY_SETTINGS.maxCarryAge + 1_000,
            tee,
          },
          now,
        ),
        fakeOperator({ id: 2, serves: ['m-b'] }, now),
      ])
      vi.spyOn(console, 'debug').mockImplementation(() => {})
      render(<RowsProbe />)
      expect(screen.getByTestId('row-1').textContent).toBe('ok|m-a|' + PROTO_VERSION)
      const grace = localStorage.getItem(PERSIST_KEY_FOR_TESTS)
      expect(grace).toContain(String(now))

      act(() => vi.advanceTimersByTime(999))
      expect(screen.getByTestId('row-1').textContent).toBe('ok|m-a|' + PROTO_VERSION)
      act(() => vi.advanceTimersByTime(1))
      expect(screen.getByTestId('row-1').textContent).toBe('failing|m-a|' + PROTO_VERSION)
      expect(screen.getByTestId('row-2').textContent).toBe('ok|m-b|' + PROTO_VERSION)
      // The rebuild judged nothing new: folding the old verdict again would
      // have restarted the display grace on stale evidence.
      expect(localStorage.getItem(PERSIST_KEY_FOR_TESTS)).toBe(grace)
    } finally {
      vi.useRealTimers()
    }
  })

  it("derives reachability='probing' while the node has not been tried", async () => {
    seedDiscovery([fakeOperator({ id: 1, ...UNTRIED })])
    render(<RowsProbe />)
    await waitFor(() => expect(screen.getByTestId('row-1').textContent).toBe('probing||'))
  })

  // The diagnostic for "the client shows fewer models than the proxy": once per
  // change however many components read the catalog, naming the nodes the
  // signer floor hides, since an operator cannot see that from its own node.
  it('logs one catalog summary per change, however many consumers mount', async () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => {})
    seedDiscovery([
      fakeOperator({ id: 41, serves: ['m-diag'] }),
      fakeOperator({ id: 42, serves: ['m-broke'], signerSpendableMicroAlgos: 0 }),
    ])

    function Consumer() {
      useOperatorCatalog()
      return null
    }
    render(
      <>
        <Consumer />
        <Consumer />
      </>,
    )
    await flush()

    const lines = info.mock.calls
      .map((c) => String(c[0]))
      .filter((l) => l.startsWith('[zs/catalog]'))
    expect(lines).toEqual([
      "[zs/catalog] 2 node(s): 2 ok · 1 signer(s) below the 5 ALGO floor · picker models (served by an 'ok' node): m-diag",
    ])
  })
})

// --- useSelectedOperator ------------------------------------------------

describe('useSelectedOperator', () => {
  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
  })

  it('returns the resolved CatalogRow when the persisted id matches a row', async () => {
    seedDiscovery([fakeOperator({ id: 7, serves: ['m-x'] })])
    fakeSession = {
      warmRecord: { selectedOperatorId: 7n, selectedModelId: 'm-x' },
      setSelectedModel: vi.fn(),
    }

    function Probe() {
      const sel = useSelectedOperator()
      return (
        <span data-testid="sel">
          {`${sel.selectedId === null ? 'null' : sel.selectedId.toString()}|${
            sel.record?.operator.id.toString() ?? 'null'
          }|${sel.isStale}`}
        </span>
      )
    }

    render(<Probe />)

    await waitFor(() => expect(screen.getByTestId('sel').textContent).toBe('7|7|false'))
  })

  it("returns isStale=true when the persisted id isn't in the catalog", async () => {
    seedDiscovery([fakeOperator({ id: 1 })])
    fakeSession = {
      warmRecord: { selectedOperatorId: 99n, selectedModelId: 'm-x' },
      setSelectedModel: vi.fn(),
    }

    function Probe() {
      const sel = useSelectedOperator()
      return (
        <span data-testid="sel">
          {`${sel.selectedId?.toString() ?? 'null'}|${sel.record === null}|${sel.isStale}`}
        </span>
      )
    }

    render(<Probe />)

    await waitFor(() => expect(screen.getByTestId('sel').textContent).toBe('99|true|true'))
  })

  it('returns selectedId=null and isStale=false when nothing is selected', async () => {
    seedDiscovery([])
    fakeSession = {
      warmRecord: { selectedOperatorId: null, selectedModelId: null },
      setSelectedModel: vi.fn(),
    }

    function Probe() {
      const sel = useSelectedOperator()
      return (
        <span data-testid="sel">
          {`${sel.selectedId === null}|${sel.record === null}|${sel.isStale}`}
        </span>
      )
    }

    render(<Probe />)

    await flush()
    await waitFor(() => expect(screen.getByTestId('sel').textContent).toBe('true|true|false'))
  })

  it('treats a missing warmRecord (legacy / cleared session) as no selection', async () => {
    seedDiscovery([])
    fakeSession = {
      warmRecord: null,
      setSelectedModel: vi.fn(),
    }

    function Probe() {
      const sel = useSelectedOperator()
      return (
        <span data-testid="sel">
          {`${sel.selectedId === null}|${sel.record === null}|${sel.isStale}`}
        </span>
      )
    }

    render(<Probe />)

    await flush()
    await waitFor(() => expect(screen.getByTestId('sel').textContent).toBe('true|true|false'))
  })
})

// --- setSelectedModel → atomic warm-session write-through --------------

describe('setSelectedModel atomic write-through', () => {
  afterEach(() => {
    cleanup()
  })

  it('commits both selectedOperatorId and selectedModelId in one call; downstream hooks observe the new pair', async () => {
    seedDiscovery([fakeOperator({ id: 3, serves: ['m-y'] })])

    const stored: Array<{
      operatorId: bigint | null
      modelId: string | null
    }> = []
    let trigger: (() => void) | null = null
    fakeSession = {
      warmRecord: { selectedOperatorId: null, selectedModelId: null },
      setSelectedModel: async (args) => {
        stored.push(args)
        // Simulate the SessionProvider refreshing the React-side
        // warmRecord after the IDB write resolves — both fields
        // updated in the same tick.
        fakeSession = {
          ...fakeSession,
          warmRecord: {
            selectedOperatorId: args.operatorId,
            selectedModelId: args.modelId,
          },
        }
        trigger?.()
      },
    }

    function Probe() {
      const sel = useSelectedOperator()
      const setSel = useSetSelectedModel()
      const [, force] = useReducer((x: number) => x + 1, 0)
      trigger = force as unknown as () => void
      return (
        <div>
          <span data-testid="id">
            {sel.selectedId === null ? 'null' : sel.selectedId.toString()}
          </span>
          <button
            data-testid="set"
            onClick={() => {
              void setSel({ operatorId: 3n, modelId: 'm-y' })
            }}
          >
            set
          </button>
        </div>
      )
    }

    render(<Probe />)

    await waitFor(() => expect(screen.getByTestId('id').textContent).toBe('null'))

    await act(async () => {
      screen.getByTestId('set').click()
    })

    await waitFor(() => expect(screen.getByTestId('id').textContent).toBe('3'))
    expect(stored).toEqual([{ operatorId: 3n, modelId: 'm-y' }])
  })

  it('drops both fields atomically when called with nulls (failure-mode (d) clear)', async () => {
    seedDiscovery([])

    const stored: Array<{
      operatorId: bigint | null
      modelId: string | null
    }> = []
    fakeSession = {
      warmRecord: { selectedOperatorId: 5n, selectedModelId: 'm-z' },
      setSelectedModel: async (args) => {
        stored.push(args)
      },
    }

    function Probe() {
      const setSel = useSetSelectedModel()
      return (
        <button
          data-testid="clear"
          onClick={() => {
            void setSel({ operatorId: null, modelId: null })
          }}
        >
          clear
        </button>
      )
    }

    render(<Probe />)

    await act(async () => {
      screen.getByTestId('clear').click()
    })

    expect(stored).toEqual([{ operatorId: null, modelId: null }])
  })
})

// --- useSelectedModel ---------------------------------------------------

describe('useSelectedModel', () => {
  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
  })

  function StaleProbe() {
    const sel = useSelectedModel()
    return (
      <span data-testid="sel">
        {`${sel.operator === null}|${sel.isStale}|${sel.staleReason ?? 'none'}`}
      </span>
    )
  }

  it('resolves the operator + modelInfo when both ids match the catalog', async () => {
    seedDiscovery([fakeOperator({ id: 7, serves: ['glm-4.6'] })])
    fakeSession = {
      warmRecord: { selectedOperatorId: 7n, selectedModelId: 'glm-4.6' },
      setSelectedModel: vi.fn(),
    }

    function Probe() {
      const sel = useSelectedModel()
      return (
        <span data-testid="sel">
          {`${sel.operator?.id.toString() ?? 'null'}|${sel.modelInfo === null ? 'null' : 'info'}|${sel.isStale}`}
        </span>
      )
    }

    render(<Probe />)

    await waitFor(() => expect(screen.getByTestId('sel').textContent).toBe('7|info|false'))
  })

  it('reports isStale=true when the persisted operator is gone from the catalog', async () => {
    seedDiscovery([fakeOperator({ id: 1, serves: ['m-x'] })])
    fakeSession = {
      warmRecord: { selectedOperatorId: 99n, selectedModelId: 'm-x' },
      setSelectedModel: vi.fn(),
    }

    function Probe() {
      const sel = useSelectedModel()
      return (
        <span data-testid="sel">
          {`${sel.operator === null}|${sel.modelInfo === null}|${sel.isStale}|${sel.staleReason ?? 'none'}`}
        </span>
      )
    }

    render(<Probe />)

    await waitFor(() =>
      expect(screen.getByTestId('sel').textContent).toBe('true|true|true|operator-missing'),
    )
  })

  it('reports isStale=true when the operator is reachable but no longer serves the selected model', async () => {
    seedDiscovery([fakeOperator({ id: 3, serves: ['something-else'] })])
    fakeSession = {
      warmRecord: { selectedOperatorId: 3n, selectedModelId: 'm-gone' },
      setSelectedModel: vi.fn(),
    }

    function Probe() {
      const sel = useSelectedModel()
      return (
        <span data-testid="sel">
          {`${sel.operator?.id.toString() ?? 'null'}|${sel.modelInfo === null}|${sel.isStale}|${sel.staleReason ?? 'none'}`}
        </span>
      )
    }

    render(<Probe />)

    await waitFor(() =>
      expect(screen.getByTestId('sel').textContent).toBe('3|true|true|model-missing'),
    )
  })

  // This arm is what makes every dispatch fallback safe, so it is worth
  // being precise about the direction: this hook feeds
  // `SyncActiveOperatorBinding`, i.e. the module-level mirror each fallback
  // path reads when it has no candidates. Leaving `operator` populated here
  // points that mirror at an unattested node, and then the several "no
  // candidates, use the selection" paths land on a live target rather than
  // on nothing.
  it('reports isStale=true with staleReason=require-tee when nothing serving the model is attested', async () => {
    __resetTeeAttestationForTests()
    seedDiscovery([fakeOperator({ id: 5, serves: ['m-plain'] })])
    fakeSession = {
      warmRecord: { selectedOperatorId: 5n, selectedModelId: 'm-plain' },
      setSelectedModel: vi.fn(),
    }
    setRequireTee(true)

    try {
      render(<StaleProbe />)
      // `operator === null` is the half that matters — it is what keeps the
      // mirror from resolving to the unattested node. The reason string is
      // there so a future favorites/staleness edit can't satisfy this by
      // firing the wrong arm.
      await waitFor(() =>
        expect(screen.getByTestId('sel').textContent).toBe('true|true|require-tee'),
      )
    } finally {
      setRequireTee(false)
    }
  })

  // A tab reopened long after its last visit: the pinned TEE node is not yet
  // tried, so no verdict can exist until its probe lands. Calling the pin stale
  // in that window is what dropped the user's pinned model on every reopen.
  //
  // A second node is held untried as well, because the require-tee arm is
  // skipped while anything probes and the selection then lands in the
  // operator-missing branch instead. Every render is recorded: the recovery
  // effect acts on the FIRST stale render, so an eventual-state assertion would
  // pass over the transient that drops the pin.
  it('holds a pinned selection unresolved, not stale, until the TEE node has been tried', async () => {
    __resetTeeAttestationForTests()
    const disc = seedDiscovery([
      fakeOperator({ id: 5, ...UNTRIED }),
      fakeOperator({ id: 6, ...UNTRIED }),
    ])
    fakeSession = {
      warmRecord: { selectedOperatorId: 5n, selectedModelId: 'grok', selectedRequireTee: true },
      setSelectedModel: vi.fn(),
    }

    const seen: string[] = []
    function Probe() {
      const sel = useSelectedModel()
      const state = `${sel.operator === null}|${sel.isStale}|${sel.staleReason ?? 'none'}`
      seen.push(state)
      return <span data-testid="sel">{state}</span>
    }

    render(<Probe />)
    // `operator === null` throughout is the security half: nothing may bind the
    // node while it is unverified.
    await waitFor(() => expect(screen.getByTestId('sel').textContent).toBe('true|false|none'))
    act(() => {
      disc.publish([
        fakeOperator({ id: 5, ...UNTRIED }),
        fakeOperator({ id: 6, serves: ['m-plain'] }),
      ])
    })
    expect(screen.getByTestId('sel').textContent).toBe('true|false|none')
    expect(seen.filter((s) => s.split('|')[1] === 'true')).toEqual([])

    act(() => {
      disc.publish([
        fakeOperator({ id: 5, ...PROBE_FAILED }),
        fakeOperator({ id: 6, serves: ['m-plain'] }),
      ])
    })
    expect(screen.getByTestId('sel').textContent).toBe('true|true|require-tee')
  })

  // A reopen inside the carry window: the saved catalog hands the pinned node
  // back reading 'ok' with its models but no verdict (a saved catalog keeps
  // none) and no try yet this page load. Every render is recorded, for the
  // reason the case above gives.
  function ReopenProbe({ seen }: { seen: string[] }) {
    const cat = useOperatorCatalog()
    const sel = useSelectedModel()
    const state =
      `${cat.rows.map((r) => r.reachability).join(',')}|` +
      `${sel.operator?.id.toString() ?? 'null'}|${sel.isStale}|${sel.isStale ? sel.staleReason : 'none'}`
    seen.push(state)
    return <span data-testid="sel">{state}</span>
  }

  const savedTeeNode = () =>
    fakeOperator({
      id: 5,
      serves: ['grok'],
      probed: undefined,
      reachable: false,
      lastRefreshAt: undefined,
      reachableAsOf: Date.now() - 45 * 60_000,
      ephemeralRecipient: undefined,
    })

  it('holds a pinned selection on a reopen inside the carry window, binding nothing, until the first cycle', async () => {
    __resetTeeAttestationForTests()
    const disc = seedDiscovery([savedTeeNode()])
    fakeSession = {
      warmRecord: { selectedOperatorId: 5n, selectedModelId: 'grok', selectedRequireTee: true },
      setSelectedModel: vi.fn(),
    }

    const seen: string[] = []
    render(<ReopenProbe seen={seen} />)
    await waitFor(() => expect(screen.getByTestId('sel').textContent).toBe('ok|null|false|none'))
    // Never stale, and never bound: the node is unverified until a cycle says
    // otherwise, and the grace has nothing to hold it by.
    expect(new Set(seen)).toEqual(new Set(['ok|null|false|none']))

    // The control: the first cycle's verdict ends the hold by binding the node.
    act(() => {
      disc.publish([
        fakeOperator({
          id: 5,
          serves: ['grok'],
          tee: fakeTeeStatus(),
          ephemeralRecipient: 'age1live',
        }),
      ])
    })
    expect(screen.getByTestId('sel').textContent).toBe('ok|5|false|none')
  })

  // The same reopen inside the display grace: the attested node's grace record
  // survives the reload, so the display predicate holds the selection and binds
  // it, where without the grace it waits unbound. Dispatch still asks the strict
  // predicate, which has no binding here and refuses.
  it('holds a pinned selection on a reopen inside the display grace through the display predicate', async () => {
    __resetTeeAttestationForTests()
    recordTeeVerdicts(fakeRows([fakeOperator({ id: 5, serves: ['grok'], tee: fakeTeeStatus() })]))
    __reloadTeeAttestationForTests()
    seedDiscovery([savedTeeNode()])
    fakeSession = {
      warmRecord: { selectedOperatorId: 5n, selectedModelId: 'grok', selectedRequireTee: true },
      setSelectedModel: vi.fn(),
    }

    const seen: string[] = []
    render(<ReopenProbe seen={seen} />)
    await waitFor(() => expect(screen.getByTestId('sel').textContent).toBe('ok|5|false|none'))
    expect(seen.filter((s) => s.split('|')[2] === 'true')).toEqual([])
  })

  describe('selectedOperatorAwaitingTeeVerdict', () => {
    // Untried this page load unless a case sets `lastResolvedAt`.
    function teeRow(over: Partial<CatalogRow>): CatalogRow {
      return {
        ...makeCatalogRow({
          operator: makeOperator(5n, 'http://tee5.example'),
          modelInfos: [['grok', TEXT_INFO]],
          tee: fakeTeeStatus(),
        }),
        ...over,
      }
    }

    beforeEach(() => {
      __resetTeeAttestationForTests()
    })

    // A saved catalog keeps no verdicts, so an untried node's TEE status says
    // nothing about it yet: a plain row waits as a TEE row does.
    it('waits on a node not yet tried this page load, TEE or not', () => {
      expect(selectedOperatorAwaitingTeeVerdict([teeRow({})], 5n, 'grok')).toBe(true)
      expect(selectedOperatorAwaitingTeeVerdict([teeRow({ tee: undefined })], 5n, 'grok')).toBe(
        true,
      )
    })

    it('filters an untried node on the model only when it lists models', () => {
      expect(selectedOperatorAwaitingTeeVerdict([teeRow({})], 5n, 'other')).toBe(false)
      const emptied = teeRow({ modelInfos: new Map() })
      expect(selectedOperatorAwaitingTeeVerdict([emptied], 5n, 'other')).toBe(true)
    })

    it.each([
      ['attested', fakeTeeStatus()],
      ['failed', failedTee()],
      ['unchecked', uncheckedTee()],
    ])('stops waiting once the node has been tried, the verdict %s', (status, tee) => {
      const row = teeRow({ lastResolvedAt: 1, ephemeralRecipient: 'age1judged', tee })
      const binding = teeBindingFor(row)
      if (!binding) throw new Error('fixture carries no tee binding')
      expect(teeAttestation(binding)?.status).toBe(status)
      expect(selectedOperatorAwaitingTeeVerdict([row], 5n, 'grok')).toBe(false)
    })

    it('stops waiting once a node has been tried, with no verdict or no TEE', () => {
      expect(selectedOperatorAwaitingTeeVerdict([teeRow({ lastResolvedAt: 1 })], 5n, 'grok')).toBe(
        false,
      )
      const plain = teeRow({ tee: undefined, lastResolvedAt: 1 })
      expect(selectedOperatorAwaitingTeeVerdict([plain], 5n, 'grok')).toBe(false)
    })

    it('never waits on another operator’s node, or with nothing selected', () => {
      expect(selectedOperatorAwaitingTeeVerdict([teeRow({})], 6n, 'grok')).toBe(false)
      expect(selectedOperatorAwaitingTeeVerdict([teeRow({})], null, 'grok')).toBe(false)
      expect(selectedOperatorAwaitingTeeVerdict([teeRow({})], 5n, null)).toBe(false)
    })
  })

  // The funding twin of the require-tee arm above, and load-bearing the same
  // way: `operator === null` is what keeps the module mirror (and therefore
  // compaction and every no-candidate dispatch fallback) off a node whose
  // signer cannot pay the fees its tickets need.
  it('reports isStale=true with staleReason=signer-underfunded when the selected node’s signer is below the floor', async () => {
    seedDiscovery([
      fakeOperator({ id: 5, serves: ['m-plain'], signerSpendableMicroAlgos: 4_999_999 }),
    ])
    fakeSession = {
      warmRecord: { selectedOperatorId: 5n, selectedModelId: 'm-plain' },
      setSelectedModel: vi.fn(),
    }

    render(<StaleProbe />)
    await waitFor(() =>
      expect(screen.getByTestId('sel').textContent).toBe('true|true|signer-underfunded'),
    )
  })

  it('resolves a funded sibling node rather than going stale when only one of the operator’s nodes is underfunded', async () => {
    seedDiscovery([
      fakeOperator({ id: 5, nodeId: 0, serves: ['m-plain'], signerSpendableMicroAlgos: 0 }),
      fakeOperator({ id: 5, nodeId: 1, serves: ['m-plain'], signerSpendableMicroAlgos: 6_000_000 }),
    ])
    fakeSession = {
      warmRecord: { selectedOperatorId: 5n, selectedModelId: 'm-plain' },
      setSelectedModel: vi.fn(),
    }

    function Probe() {
      const sel = useSelectedModel()
      return (
        <span data-testid="sel">
          {`${sel.operator?.nodeId.toString() ?? 'null'}|${sel.isStale}`}
        </span>
      )
    }

    render(<Probe />)
    // Node 1, not node 0: the lowest node id is the final tiebreak, so without
    // funding ranking above it the broke node would be the one mirrored.
    await waitFor(() => expect(screen.getByTestId('sel').textContent).toBe('1|false'))
  })

  function FundingProbe() {
    const cat = useOperatorCatalog()
    const sel = useSelectedModel()
    const reach = cat.rows.map((r) => r.reachability).join(',')
    return (
      <span data-testid="sel">
        {`${reach}|${cat.signerBalancesLive}|${sel.isStale}|${sel.operator?.nodeId.toString() ?? 'null'}`}
      </span>
    )
  }

  // Funding outranks reachability: a broke node that answers is no target at
  // all, while a funded one that is failing may recover.
  it('prefers a funded failing sibling over a broke reachable one', async () => {
    seedDiscovery([
      fakeOperator({ id: 5, nodeId: 0, serves: ['m-plain'], signerSpendableMicroAlgos: 0 }),
      // Answered a minute ago and fails now, so it keeps what it served.
      fakeOperator({
        id: 5,
        nodeId: 1,
        serves: ['m-plain'],
        signerSpendableMicroAlgos: 9_000_000,
        ...PROBE_FAILED,
        reachableAsOf: Date.now() - 60_000,
      }),
    ])
    fakeSession = {
      warmRecord: { selectedOperatorId: 5n, selectedModelId: 'm-plain' },
      setSelectedModel: vi.fn(),
    }

    render(<FundingProbe />)
    await waitFor(() =>
      expect(screen.getByTestId('sel').textContent).toBe('ok,failing|true|false|1'),
    )
  })

  // "Every serving node is broke" counts serving nodes from their details, so a
  // funded sibling not yet tried is missing from the count.
  it('does not go stale over a broke node while its funded sibling is still untried', async () => {
    const broke = fakeOperator({
      id: 5,
      nodeId: 0,
      serves: ['m-plain'],
      signerSpendableMicroAlgos: 0,
    })
    const disc = seedDiscovery([
      broke,
      fakeOperator({ id: 5, nodeId: 1, signerSpendableMicroAlgos: 6_000_000, ...UNTRIED }),
    ])
    fakeSession = {
      warmRecord: { selectedOperatorId: 5n, selectedModelId: 'm-plain' },
      setSelectedModel: vi.fn(),
    }

    render(<FundingProbe />)
    // The balances are in and node 0 reads broke, but node 1 is untried.
    await waitFor(() =>
      expect(screen.getByTestId('sel').textContent).toBe('ok,probing|true|false|0'),
    )

    act(() => {
      disc.publish([
        broke,
        fakeOperator({
          id: 5,
          nodeId: 1,
          serves: ['m-plain'],
          signerSpendableMicroAlgos: 6_000_000,
        }),
      ])
    })
    expect(screen.getByTestId('sel').textContent).toBe('ok,ok|true|false|1')
  })

  it('reports isStale=false while discovery boot is still in flight (reload race guard)', async () => {
    // Reload race: warmRecord hydrates synchronously from IDB, but discovery's
    // boot is still running on first mount. The stale verdict must wait for
    // it — otherwise a reload would flag every persisted pair as stale, fire
    // the banner, and clear the warm-session record before the catalog has
    // had a chance to emit the rows.
    seedDiscovery()
    fakeSession = {
      warmRecord: { selectedOperatorId: 7n, selectedModelId: 'glm-4.6' },
      setSelectedModel: vi.fn(),
    }

    function Probe() {
      const sel = useSelectedModel()
      return <span data-testid="sel">{`${sel.operator === null}|${sel.isStale}`}</span>
    }

    render(<Probe />)

    // Without the hasResolvedOnce guard the missing-row branch would
    // fire isStale=true immediately. Wait several microtask turns to
    // confirm the value is genuinely held at false until boot settles.
    await flush()
    expect(screen.getByTestId('sel').textContent).toBe('true|false')
  })

  it('reports isStale=false while the selected node has not been tried', async () => {
    seedDiscovery([fakeOperator({ id: 3, ...UNTRIED })])
    fakeSession = {
      warmRecord: { selectedOperatorId: 3n, selectedModelId: 'm-anything' },
      setSelectedModel: vi.fn(),
    }

    function Probe() {
      const sel = useSelectedModel()
      return (
        <span data-testid="sel">
          {`${sel.operator?.id.toString() ?? 'null'}|${sel.modelInfo === null}|${sel.isStale}`}
        </span>
      )
    }

    render(<Probe />)

    await waitFor(() => expect(screen.getByTestId('sel').textContent).toBe('3|true|false'))
  })

  it('holds isStale=false while ANOTHER operator is untried, then goes stale once the catalog settles', async () => {
    // Login/refresh load race: the persisted operator answers 'ok' without the
    // selected model, but a sibling operator is still untried and might yet
    // advertise it. Flagging stale now would clear the warm-session pair and
    // auto-open the picker on every refresh (the amber banner flash). isStale
    // must wait until every node has been tried.
    const op3 = fakeOperator({ id: 3, serves: ['something-else'] })
    const disc = seedDiscovery([op3, fakeOperator({ id: 4, ...UNTRIED })])
    fakeSession = {
      warmRecord: { selectedOperatorId: 3n, selectedModelId: 'm-gone' },
      setSelectedModel: vi.fn(),
    }

    function Probe() {
      const sel = useSelectedModel()
      return (
        <span data-testid="sel">
          {`${sel.operator?.id.toString() ?? 'null'}|${sel.modelInfo === null}|${sel.isStale}`}
        </span>
      )
    }

    render(<Probe />)

    await waitFor(() => expect(screen.getByTestId('sel').textContent).toBe('3|true|false'))

    // Catalog settles (op4 also doesn't serve the model) → genuine stale.
    act(() => {
      disc.publish([op3, fakeOperator({ id: 4, serves: ['yet-another'] })])
    })
    expect(screen.getByTestId('sel').textContent).toBe('3|true|true')
  })

  it('returns nothing-selected when either id is null', async () => {
    seedDiscovery([])
    fakeSession = {
      warmRecord: { selectedOperatorId: 1n, selectedModelId: null },
      setSelectedModel: vi.fn(),
    }

    function Probe() {
      const sel = useSelectedModel()
      return (
        <span data-testid="sel">
          {`${sel.operator === null}|${sel.modelInfo === null}|${sel.isStale}`}
        </span>
      )
    }

    render(<Probe />)

    await flush()
    await waitFor(() => expect(screen.getByTestId('sel').textContent).toBe('true|true|false'))
  })

  it('resolves the in-loop image-tool node when a multi-node operator has a text-only lowest node', async () => {
    // operator/node split: operator 7 runs two nodes. The lowest-nodeId node
    // serves glm-4.6 text-only; a higher-nodeId sibling serves the SAME model
    // with the in-loop image-tool factor. The persisted selection pins only the
    // operator id, so resolution must re-pick the capable node — otherwise the
    // composer's image-tool settings vanish even though the picker badge shows
    // them.
    seedDiscovery([
      fakeOperator({ id: 7, nodeId: 0, serves: ['glm-4.6'] }),
      fakeOperator({ id: 7, nodeId: 1, serves: { 'glm-4.6': { imageToolRateMicroUsdc: 4000 } } }),
    ])
    fakeSession = {
      warmRecord: { selectedOperatorId: 7n, selectedModelId: 'glm-4.6' },
      setSelectedModel: vi.fn(),
    }

    function Probe() {
      const sel = useSelectedModel()
      return (
        <span data-testid="sel">
          {`${sel.operator?.nodeId.toString() ?? 'null'}|${sel.modelInfo?.imageToolRateMicroUsdc ?? 'none'}|${modelInfoOffersImageTools(sel.modelInfo)}|${sel.isStale}`}
        </span>
      )
    }

    render(<Probe />)

    // Node 1 (image-tool-capable) wins over node 0 (lowest id, text-only).
    await waitFor(() => expect(screen.getByTestId('sel').textContent).toBe('1|4000|true|false'))
  })

  it('resolves the image-output node so the composer can offer image generation', async () => {
    // Same collapse, the image-OUTPUT axis: the capable node declares
    // outputModalities=['image'] + image generation — what the composer's
    // sendMode reads to switch the popover into the image-tool budget controls.
    seedDiscovery([
      fakeOperator({ id: 9, nodeId: 0, serves: ['img-model'] }),
      fakeOperator({
        id: 9,
        nodeId: 2,
        serves: {
          'img-model': {
            outputModalities: ['image'],
            imageRateMicroUsdc: 1000,
            advertisesImageGen: true,
          },
        },
      }),
    ])
    fakeSession = {
      warmRecord: { selectedOperatorId: 9n, selectedModelId: 'img-model' },
      setSelectedModel: vi.fn(),
    }

    function Probe() {
      const sel = useSelectedModel()
      const producesImage = (sel.modelInfo?.outputModalities ?? []).includes('image')
      return (
        <span data-testid="sel">
          {`${sel.operator?.nodeId.toString() ?? 'null'}|${sel.modelInfo?.imageRateMicroUsdc ?? 'none'}|${producesImage}`}
        </span>
      )
    }

    render(<Probe />)

    // Node 2 (image-output) wins over node 0 (lowest id, text-only).
    await waitFor(() => expect(screen.getByTestId('sel').textContent).toBe('2|1000|true'))
  })
})

// --- uniqueModelsFromCatalog (dedup + deterministic default) ------------

function makeCatalogRow(args: {
  operator: RoutableNode
  modelInfos: Array<[string, ModelInfo]>
  builtinTools?: ZsBuiltinToolEntry[]
  tee?: TEEStatus
  ephemeralRecipient?: string
  signerSpendableMicroAlgos?: number
}): CatalogRow {
  const modelInfos = new Map(args.modelInfos)
  return {
    operator: args.operator,
    models: Array.from(modelInfos.keys()),
    modelInfos,
    builtinTools: args.builtinTools ?? [],
    tee: args.tee,
    ephemeralRecipient: args.ephemeralRecipient,
    signerSpendableMicroAlgos: args.signerSpendableMicroAlgos,
    reachability: 'ok',
    // A reachable ('ok') row carries a wire-compatible protoVersion in
    // production, and the shared selectTargets path the default-pick goes
    // through re-checks it. Set it so these fixtures are realistic rather than
    // 'ok'-but-unversioned.
    protoVersion: PROTO_VERSION,
  }
}

const TEXT_INFO: ModelInfo = {
  inputModalities: ['text'],
  outputModalities: ['text'],
}

// The base for any fixture that declares a price. Both rates, always: the shared
// primitive prices a request as input·tokens + output·tokens and treats a
// HALF-declared card as unpriceable — +Infinity, since it can't tell a free rate
// from an unadvertised one (the price_sort_partial_declaration golden vector
// pins this). A fixture carrying an input rate alone would tie every operator at
// +Infinity and fall through to the id tiebreak, so the price cases below would
// pass while testing nothing about price.
//
// The output rate is a CONSTANT so those cases still turn on the input rate they
// vary, which is what their names and comments describe. `TEXT_INFO` on its own
// stays genuinely unpriced, for the cases that need one.
const PRICED_INFO: ModelInfo = { ...TEXT_INFO, outputUsdPer1m: 10 }

describe('uniqueModelsFromCatalog', () => {
  it('dedupes by modelId — N operators serving the same model produce one row', () => {
    const op1 = makeOperator(1n, 'http://op1.example')
    const op2 = makeOperator(2n, 'http://op2.example')
    const op3 = makeOperator(3n, 'http://op3.example')
    const out = uniqueModelsFromCatalog([
      makeCatalogRow({
        operator: op1,
        modelInfos: [
          ['glm-4.6', TEXT_INFO],
          ['glm-4.7', TEXT_INFO],
        ],
      }),
      makeCatalogRow({
        operator: op2,
        modelInfos: [['glm-4.6', TEXT_INFO]],
      }),
      makeCatalogRow({
        operator: op3,
        modelInfos: [['glm-4.7', TEXT_INFO]],
      }),
    ])
    expect(out.map((r) => r.modelId)).toEqual(['glm-4.6', 'glm-4.7'])
    const glm46 = out.find((r) => r.modelId === 'glm-4.6')!
    expect(glm46.servingOperators.map((s) => s.operator.id)).toEqual([1n, 2n])
  })

  it('carries the DEFAULT operator’s builtin tools onto the row', () => {
    // The picker's affordability floor prices the tool-loop headroom and the
    // in-loop image budget from this list, so it must come from the operator the
    // row's click actually commits — not from some other serving operator.
    const tool = (type: string): ZsBuiltinToolEntry => ({ type })
    const op1 = makeOperator(1n, 'http://op1.example')
    const op2 = makeOperator(2n, 'http://op2.example')
    const out = uniqueModelsFromCatalog([
      makeCatalogRow({
        operator: op1,
        modelInfos: [['shared', TEXT_INFO]],
        builtinTools: [tool('zs_web_search')],
      }),
      makeCatalogRow({
        operator: op2,
        modelInfos: [['shared', TEXT_INFO]],
        builtinTools: [tool('zs_image_generation')],
      }),
    ])
    expect(out[0].defaultOperator.id).toBe(1n)
    expect(out[0].defaultBuiltinTools.map((t) => t.type)).toEqual(['zs_web_search'])
  })

  it('holds staging nodes out of the picker unless allowStaging is on', () => {
    const prod = makeOperator(1n, 'http://prod.example')
    const staging = { ...makeOperator(2n, 'http://staging.example'), staging: 1 }
    const rows = [
      makeCatalogRow({ operator: prod, modelInfos: [['shared', TEXT_INFO]] }),
      makeCatalogRow({
        operator: staging,
        modelInfos: [
          ['shared', TEXT_INFO],
          ['staging-only', TEXT_INFO],
        ],
      }),
    ]

    // Default (allowStaging off): the staging-only model disappears entirely, and
    // the staging node is kept out of the shared model's clickable
    // servingOperators list (so a held-out node can't be selected then refused).
    const off = uniqueModelsFromCatalog(rows)
    expect(off.map((r) => r.modelId)).toEqual(['shared'])
    expect(off[0].servingOperators.map((s) => s.operator.id)).toEqual([1n]) // staging op 2 hidden

    // allowStaging on: the staging-only model appears (its only server is the
    // staging node), and the staging node joins the shared model's serving list.
    // Locks the ON path — projecting `staging` onto the operator means the
    // picker's selectTargets must pass allow_staging or step 6b would drop them.
    const on = uniqueModelsFromCatalog(rows, false, [], false, true)
    expect(on.map((r) => r.modelId)).toEqual(['shared', 'staging-only'])
    expect(
      on.find((r) => r.modelId === 'shared')!.servingOperators.map((s) => s.operator.id),
    ).toEqual([1n, 2n])
    expect(on.find((r) => r.modelId === 'staging-only')!.defaultOperator.id).toBe(2n)
  })

  // Dispatch votes over the whole catalog, so the picker must too: a node held
  // out as a target still says which bytes the model is. Voting over the
  // eligible slice let one honest owner's funding dip dissolve the consensus
  // and hand the representative to the contradicting operator.
  it('keeps an underfunded peer in the weights vote that picks the representative', () => {
    const info = (inputUsd: number, digest: string): ModelInfo => ({
      ...PRICED_INFO,
      inputUsdPer1m: inputUsd,
      weightsDigest: digest,
    })
    const owned = (id: bigint, owner: string) => ({
      ...makeOperator(id, `http://op${id}.example`),
      ownerAddr: owner.padEnd(58, owner),
    })
    const out = uniqueModelsFromCatalog([
      // Owner A agrees with B but can't pay fees right now.
      makeCatalogRow({
        operator: owned(1n, 'A'),
        modelInfos: [['m', info(3, 'sha256:x')]],
        signerSpendableMicroAlgos: 0,
      }),
      makeCatalogRow({ operator: owned(2n, 'B'), modelInfos: [['m', info(5, 'sha256:x')]] }),
      // Cheapest, and the lone dissenter.
      makeCatalogRow({ operator: owned(3n, 'C'), modelInfos: [['m', info(1, 'sha256:y')]] }),
    ])

    const row = out.find((r) => r.modelId === 'm')!
    expect(row.defaultOperator.id).toBe(2n)
    // Still held out as a target.
    expect(row.servingOperators.map((s) => s.operator.id)).not.toContain(1n)
  })

  it('hides a model only an underfunded signer serves, and never defaults a shared model to one', () => {
    const broke = { ...makeOperator(1n, 'http://broke.example'), signingAddr: 'SIGNER-BROKE' }
    const funded = { ...makeOperator(2n, 'http://funded.example'), signingAddr: 'SIGNER-OK' }
    const unread = { ...makeOperator(3n, 'http://unread.example'), signingAddr: 'SIGNER-NEW' }
    const out = uniqueModelsFromCatalog([
      // Cheapest by id, so without the gate it would be the shared row's default.
      makeCatalogRow({
        operator: broke,
        modelInfos: [
          ['shared', TEXT_INFO],
          ['broke-only', TEXT_INFO],
        ],
        signerSpendableMicroAlgos: 4_999_999,
      }),
      makeCatalogRow({
        operator: funded,
        modelInfos: [['shared', TEXT_INFO]],
        signerSpendableMicroAlgos: 5_000_000,
      }),
      // Never read: eligible, so its model stays in the picker.
      makeCatalogRow({ operator: unread, modelInfos: [['unread-only', TEXT_INFO]] }),
    ])

    expect(out.map((r) => r.modelId)).toEqual(['shared', 'unread-only'])
    const shared = out.find((r) => r.modelId === 'shared')!
    expect(shared.defaultOperator.id).toBe(2n)
    expect(shared.servingOperators.map((s) => s.operator.id)).toEqual([2n])
  })

  // "Attested nodes only" reads the OPPOSITE way round from allowStaging above,
  // and conflating the two is what made a genuinely-attested node blink out of
  // the picker once per key rotation. `filterAttested` is deliberately LAXER
  // than the shared `require_tee` gate — it keeps a node that attested moments
  // ago and is between ephemeral keys, because rendering a row sends no prompt.
  // Threading `require_tee` into the per-model selectTargets below it handed
  // that decision straight back to the strict gate: `tr.operators` came back
  // empty, no `defRow`, row dropped. Reported from a live node twice.
  describe('attested-only', () => {
    /** One TEE node carrying `tee` for `recipient`, and one plain node. */
    function attestedRows(tee: TEEStatus, recipient: string | null = 'age1seated'): CatalogRow[] {
      return [
        makeCatalogRow({
          operator: makeOperator(1n, 'http://tee.example'),
          modelInfos: [['m-tee', TEXT_INFO]],
          tee,
          ...(recipient !== null && { ephemeralRecipient: recipient }),
        }),
        makeCatalogRow({
          operator: makeOperator(2n, 'http://plain.example'),
          modelInfos: [['m-plain', TEXT_INFO]],
        }),
      ]
    }

    // The node between keys: its last attested verdict, folded into the display
    // grace as the catalog does once per snapshot, and a row whose new ephemeral
    // has not verified yet, so no binding and no verdict to read.
    function rotatedRows(): CatalogRow[] {
      recordTeeVerdicts(attestedRows(fakeTeeStatus()))
      return attestedRows(fakeTeeStatus(), null)
    }

    beforeEach(() => {
      __resetTeeAttestationForTests()
    })

    it('keeps only attested nodes when the preference is on', () => {
      const out = uniqueModelsFromCatalog(
        attestedRows(fakeTeeStatus()),
        false,
        [],
        false,
        false,
        false,
        true,
      )
      expect(out.map((r) => r.modelId)).toEqual(['m-tee'])
    })

    // THE regression. Same fleet, same verdict — the node has merely rotated
    // its ephemeral, which it does every 20 minutes.
    it('keeps an attested node whose ephemeral has rotated', () => {
      const rotated = rotatedRows()
      const out = uniqueModelsFromCatalog(rotated, false, [], false, false, false, true)
      expect(out.map((r) => r.modelId)).toEqual(['m-tee'])
      // ...and it is still not DISPATCHABLE, which is the other half of the
      // split. The routing descriptor the picker projects says so.
      expect(catalogRowToSelectionOperator(rotated[0]).tee_attested).toBe(false)
    })

    it('is a no-op when the preference is off', () => {
      const out = uniqueModelsFromCatalog(attestedRows(fakeTeeStatus()))
      expect(out.map((r) => r.modelId)).toEqual(['m-plain', 'm-tee'])
    })

    // `teeAttestedOnly` is what the picker's badge and the per-selection routing
    // pin both read, so it has to be a fact about the NODES rather than a
    // restatement of which pass produced the row.
    describe('teeAttestedOnly', () => {
      it('is false for every row when nothing has been verified', () => {
        const out = uniqueModelsFromCatalog(attestedRows(uncheckedTee()))
        expect(out.map((r) => [r.modelId, r.teeAttestedOnly])).toEqual([
          ['m-plain', false],
          ['m-tee', false],
        ])
      })

      it('is true only for the model whose nodes are all attested', () => {
        const out = uniqueModelsFromCatalog(attestedRows(fakeTeeStatus()))
        expect(out.find((r) => r.modelId === 'm-tee')!.teeAttestedOnly).toBe(true)
        expect(out.find((r) => r.modelId === 'm-plain')!.teeAttestedOnly).toBe(false)
      })

      // The DISPLAY predicate, so the badge survives the ~20-minute ephemeral
      // rotation. The strict predicate would drop this node and unbadge a fleet
      // that is genuinely attested — the same bug the row filter above exists to
      // avoid, one layer further in.
      it('stays true across an ephemeral rotation', () => {
        const out = uniqueModelsFromCatalog(rotatedRows())
        expect(out.find((r) => r.modelId === 'm-tee')!.teeAttestedOnly).toBe(true)
      })

      it('is true on every row when the global preference is on', () => {
        const out = uniqueModelsFromCatalog(
          attestedRows(fakeTeeStatus()),
          false,
          [],
          false,
          false,
          false,
          true,
        )
        expect(out.every((r) => r.teeAttestedOnly)).toBe(true)
      })

      // Computed per NODE, before the operator collapse. One operator with an
      // attested node and an unattested sibling must read false — dispatch under
      // the pin takes the first and without it may take the second, and the
      // operator-collapsed `servingOperators` is identical either way, so a
      // collapse-level computation could never see the difference.
      it('is false for an operator whose sibling node is unattested', () => {
        const seated = makeCatalogRow({
          operator: makeOperator(1n, 'http://tee.example'),
          modelInfos: [['m-shared', TEXT_INFO]],
          tee: fakeTeeStatus(),
          ephemeralRecipient: 'age1seated',
        })
        const sibling = makeCatalogRow({
          // Same OPERATOR id, different node — the sibling that carries no TEE.
          operator: { ...makeOperator(1n, 'http://plain.example'), nodeId: 1n },
          modelInfos: [['m-shared', TEXT_INFO]],
        })
        const out = uniqueModelsFromCatalog([seated, sibling])
        const row = out.find((r) => r.modelId === 'm-shared')!
        expect(row.teeAttestedOnly).toBe(false)
        // The collapse really does hide it: one entry, so nothing downstream of
        // `servingOperators` could have recovered this.
        expect(row.servingOperators).toHaveLength(1)
      })

      // A SECOND, SEPARATE `every` — the SDK's post-merge AND,
      // which the per-node cases above cannot reach. Merging spellings UNIONS
      // their node sets, so the two diverge only on a merged row whose members
      // DISAGREE about attestation, which is exactly this fixture. `unifyEquivalent`
      // is on by default in production, so a badge here vouches for a merged
      // identity the user sees as one model.
      it('is false for a merged row whose peer spelling is unattested', () => {
        const SOURCE = 'hf:zai-org/GLM-5.2'
        const teeRow = makeCatalogRow({
          operator: makeOperator(1n, 'http://tee.example'),
          modelInfos: [['glm-5.2', { ...TEXT_INFO, source: SOURCE }]],
          tee: fakeTeeStatus(),
          ephemeralRecipient: 'age1seated',
        })
        const plainRow = makeCatalogRow({
          operator: makeOperator(2n, 'http://plain.example'),
          modelInfos: [['zai-org/GLM-5.2', { ...TEXT_INFO, source: SOURCE }]],
        })
        const out = uniqueModelsFromCatalog([teeRow, plainRow], false, [], false, false, true)
        expect(out).toHaveLength(1)
        // The unattested spelling is genuinely inside this row, so the badge would
        // be a claim about nodes that never attested.
        expect(out[0].servingOperators.map((s) => s.operator.id)).toEqual([1n, 2n])
        expect(out[0].teeAttestedOnly).toBe(false)
      })

      // The control for the case above: same merge, both spellings attested ⇒ the
      // merged row keeps the badge. Without this, hard-coding the merged value to
      // `false` would pass — and the all-attested merged model would silently lose
      // its badge and its pin.
      it('is true for a merged row whose every spelling is attested', () => {
        const SOURCE = 'hf:zai-org/GLM-5.2'
        const rows = [
          makeCatalogRow({
            operator: makeOperator(1n, 'http://tee1.example'),
            modelInfos: [['glm-5.2', { ...TEXT_INFO, source: SOURCE }]],
            tee: fakeTeeStatus(),
            ephemeralRecipient: 'age1seated-a',
          }),
          makeCatalogRow({
            operator: makeOperator(2n, 'http://tee2.example'),
            modelInfos: [['zai-org/GLM-5.2', { ...TEXT_INFO, source: SOURCE }]],
            tee: fakeTeeStatus(),
            ephemeralRecipient: 'age1seated-b',
          }),
        ]
        const out = uniqueModelsFromCatalog(rows, false, [], false, false, true)
        expect(out).toHaveLength(1)
        expect(out[0].teeAttestedOnly).toBe(true)
      })
    })

    // The two lists the picker composes from. `rows` keeps today's exact meaning;
    // `attestedRows` is the attested view, and is the SAME array when the global
    // preference is on so every consumer can read it without asking which
    // preference produced it.
    describe('uniqueModelRowVariants', () => {
      it('returns rows identical to uniqueModelsFromCatalog (the extraction changed nothing)', () => {
        const rows = attestedRows(fakeTeeStatus())
        expect(uniqueModelRowVariants(rows).rows).toEqual(uniqueModelsFromCatalog(rows))
      })

      it('restricts attestedRows to the attested slice', () => {
        const { rows: plain, attestedRows: attested } = uniqueModelRowVariants(
          attestedRows(fakeTeeStatus()),
        )
        expect(plain.map((r) => r.modelId)).toEqual(['m-plain', 'm-tee'])
        expect(attested.map((r) => r.modelId)).toEqual(['m-tee'])
        expect(attested.every((r) => r.teeAttestedOnly)).toBe(true)
      })

      it('yields an empty attested view when nothing is verified', () => {
        expect(uniqueModelRowVariants(attestedRows(uncheckedTee())).attestedRows).toEqual([])
      })

      // Same array, not merely equal: it is what lets `composePickerRows` drop
      // every twin by identity and lets the recovery paths read `attestedRows`
      // unconditionally.
      it('returns the SAME array for both views when the preference is on', () => {
        const out = uniqueModelRowVariants(
          attestedRows(fakeTeeStatus()),
          false,
          [],
          false,
          false,
          false,
          true,
        )
        expect(out.attestedRows).toBe(out.rows)
      })

      // The label pass runs per pass and strips the publisher org only from
      // rows whose bare name does not collide, so the two passes can reach
      // opposite verdicts on one model. Left alone the twins render as
      // `grok-4.6` and `x-ai/grok-4.6`, which reads as two different models
      // rather than one model on two kinds of hardware.
      it('harmonizes the twins’ display labels', () => {
        // Two models sharing the bare name `m`: the plain pass sees the
        // collision and keeps both qualified, the attested pass sees only one.
        const rows = [
          makeCatalogRow({
            operator: makeOperator(1n, 'http://tee.example'),
            modelInfos: [['a/m', TEXT_INFO]],
            tee: fakeTeeStatus(),
            ephemeralRecipient: 'age1seated',
          }),
          makeCatalogRow({
            operator: makeOperator(2n, 'http://plain.example'),
            modelInfos: [['b/m', TEXT_INFO]],
          }),
        ]
        const out = uniqueModelRowVariants(rows)
        const plainTwin = out.rows.find((r) => r.modelId === 'a/m')!
        const badgedTwin = out.attestedRows.find((r) => r.modelId === 'a/m')!
        expect(badgedTwin.displayModelId).toBe(plainTwin.displayModelId)
      })
    })

    // The predicate behind `useSelectedModel`'s require-tee arm. Tested here
    // rather than at the hook because the discriminating case needs an
    // ATTESTED PEER beside an unattested selection serving the same model.
    describe('selectedOperatorIsAttestedForDisplay', () => {
      // Both operators serve the SAME model; only operator 1 is attested.
      function sharedModelRows(): CatalogRow[] {
        return [
          makeCatalogRow({
            operator: makeOperator(1n, 'http://tee.example'),
            modelInfos: [['m-shared', TEXT_INFO]],
            tee: fakeTeeStatus(),
            ephemeralRecipient: 'age1seated',
          }),
          makeCatalogRow({
            operator: makeOperator(2n, 'http://plain.example'),
            modelInfos: [['m-shared', TEXT_INFO]],
          }),
        ]
      }

      it('is true for a selected operator that is itself attested', () => {
        expect(selectedOperatorIsAttestedForDisplay(sharedModelRows(), 1n, 'm-shared')).toBe(true)
      })

      // THE regression, and the reason this is not a model-wide `some`: the
      // selection is unattested while a peer serving the same model is
      // attested. Answering true here returns the UNATTESTED selection to
      // `SyncActiveOperatorBinding`, and compaction sends the conversation to
      // it without ever consulting `resolveDispatchCandidates`.
      it('is false for an unattested selection even when a PEER serving the model is attested', () => {
        expect(selectedOperatorIsAttestedForDisplay(sharedModelRows(), 2n, 'm-shared')).toBe(false)
      })

      it('is false when the selected operator does not serve the model at all', () => {
        expect(selectedOperatorIsAttestedForDisplay(sharedModelRows(), 1n, 'm-other')).toBe(false)
      })

      // Fail closed on no selection: there is no operator to have attested.
      it('is false with nothing selected', () => {
        const rows = sharedModelRows()
        expect(selectedOperatorIsAttestedForDisplay(rows, null, 'm-shared')).toBe(false)
        expect(selectedOperatorIsAttestedForDisplay(rows, 1n, null)).toBe(false)
      })
    })

    // The predicate above passes at OPERATOR granularity; this chooses the NODE.
    // The gap between the two is a real hole, because the row picked here becomes
    // the mirror that conversation compaction dispatches from directly, with no
    // strict gate anywhere on that path.
    describe('representativeRowFor', () => {
      /** One operator, two nodes: node 1 carries `tee`, node 0 none — and node 0
       *  WINS `preferSelectedModelRow`'s lowest-nodeId tiebreak. So the unfiltered
       *  fold binds the unattested sibling, which is exactly the defect. */
      function siblingNodes(tee: TEEStatus): CatalogRow[] {
        return [
          makeCatalogRow({
            operator: makeOperator(1n, 'http://plain.example', 0n),
            modelInfos: [['m-shared', TEXT_INFO]],
          }),
          makeCatalogRow({
            operator: makeOperator(1n, 'http://tee.example', 1n),
            modelInfos: [['m-shared', TEXT_INFO]],
            tee,
            ephemeralRecipient: 'age1seated',
          }),
        ]
      }

      it('binds the attested node rather than the winning unattested sibling', () => {
        const rows = siblingNodes(fakeTeeStatus())
        // The operator-level arm is satisfied either way, so it cannot catch this.
        expect(selectedOperatorIsAttestedForDisplay(rows, 1n, 'm-shared')).toBe(true)
        expect(representativeRowFor(rows, 1n, 'm-shared', true)!.operator.nodeId).toBe(1n)
      })

      // The control. Without the constraint the tiebreak stands, which is what
      // makes the case above a genuine difference rather than a fixture in which
      // the attested node would have won anyway.
      it('keeps the ordinary tiebreak when nothing is constrained', () => {
        const rows = siblingNodes(fakeTeeStatus())
        expect(representativeRowFor(rows, 1n, 'm-shared', false)!.operator.nodeId).toBe(0n)
      })

      // No attested sibling at all ⇒ null, which `useSelectedModel` turns into a
      // stale selection and a banner. Binding the unattested node and letting
      // dispatch refuse it later would strand the user with no explanation.
      it('returns null when the operator has no attested node', () => {
        expect(representativeRowFor(siblingNodes(uncheckedTee()), 1n, 'm-shared', true)).toBeNull()
      })
    })
  })

  it('collapses an operators many nodes into ONE serving entry (operator/node split)', () => {
    // Operator 1 runs three nodes (one CatalogRow each), all serving m-shared;
    // operator 2 runs one node. The picker pin is operator-level, so the
    // serving-operators summary must show 2 operators, not 4 nodes — the bug
    // that surfaced as "5 operators serving it" for a single multi-node operator.
    const out = uniqueModelsFromCatalog([
      makeCatalogRow({
        operator: makeOperator(1n, 'http://op1-n1.example', 1n),
        modelInfos: [['m-shared', TEXT_INFO]],
      }),
      makeCatalogRow({
        operator: makeOperator(1n, 'http://op1-n2.example', 2n),
        modelInfos: [['m-shared', TEXT_INFO]],
      }),
      makeCatalogRow({
        operator: makeOperator(1n, 'http://op1-n3.example', 3n),
        modelInfos: [['m-shared', TEXT_INFO]],
      }),
      makeCatalogRow({
        operator: makeOperator(2n, 'http://op2-n1.example', 1n),
        modelInfos: [['m-shared', TEXT_INFO]],
      }),
    ])
    expect(out).toHaveLength(1)
    expect(out[0].servingOperators.map((s) => s.operator.id)).toEqual([1n, 2n])
    // The representative for operator 1 is its lowest-node-id 'ok' node.
    const op1 = out[0].servingOperators.find((s) => s.operator.id === 1n)!
    expect(op1.operator.nodeId).toBe(1n)
  })

  it('picks the reachable node as an operators representative when a sibling is failing', () => {
    // Operator 5 has a failing node (lower id) and an ok node (higher id). The
    // collapse must surface the 'ok' one so the entry is clickable/usable.
    const failing = makeCatalogRow({
      operator: makeOperator(5n, 'http://op5-n1.example', 1n),
      modelInfos: [['m-shared', TEXT_INFO]],
    })
    failing.reachability = 'failing'
    const okNode = makeCatalogRow({
      operator: makeOperator(5n, 'http://op5-n2.example', 2n),
      modelInfos: [['m-shared', TEXT_INFO]],
    })
    const out = uniqueModelsFromCatalog([failing, okNode])
    expect(out).toHaveLength(1)
    expect(out[0].servingOperators).toHaveLength(1)
    expect(out[0].servingOperators[0].operator.nodeId).toBe(2n)
    expect(out[0].servingOperators[0].reachability).toBe('ok')
  })

  it('deterministic default operator: lowest declared input price wins', () => {
    const cheap = makeOperator(7n, 'http://cheap.example')
    const expensive = makeOperator(2n, 'http://expensive.example')
    const out = uniqueModelsFromCatalog([
      makeCatalogRow({
        operator: cheap,
        modelInfos: [['m-shared', { ...PRICED_INFO, inputUsdPer1m: 1.5 }]],
      }),
      makeCatalogRow({
        operator: expensive,
        modelInfos: [['m-shared', { ...PRICED_INFO, inputUsdPer1m: 4.0 }]],
      }),
    ])
    expect(out).toHaveLength(1)
    // Cheap (id 7) wins despite having the larger registered id, because
    // the price axis is consulted before the id tiebreaker.
    expect(out[0].defaultOperator.id).toBe(7n)
    expect(out[0].defaultModelInfo?.inputUsdPer1m).toBe(1.5)
  })

  it('deterministic default operator: smallest registered id breaks ties when prices match', () => {
    const earlier = makeOperator(2n, 'http://earlier.example')
    const later = makeOperator(7n, 'http://later.example')
    const out = uniqueModelsFromCatalog([
      makeCatalogRow({
        operator: later,
        modelInfos: [['m-shared', { ...PRICED_INFO, inputUsdPer1m: 2.0 }]],
      }),
      makeCatalogRow({
        operator: earlier,
        modelInfos: [['m-shared', { ...PRICED_INFO, inputUsdPer1m: 2.0 }]],
      }),
    ])
    expect(out[0].defaultOperator.id).toBe(2n)
  })

  it('deterministic default operator: smallest id when neither operator has declared a rate', () => {
    const earlier = makeOperator(4n, 'http://earlier.example')
    const later = makeOperator(11n, 'http://later.example')
    const out = uniqueModelsFromCatalog([
      makeCatalogRow({
        operator: later,
        modelInfos: [['m-shared', TEXT_INFO]],
      }),
      makeCatalogRow({
        operator: earlier,
        modelInfos: [['m-shared', TEXT_INFO]],
      }),
    ])
    expect(out[0].defaultOperator.id).toBe(4n)
    expect(out[0].defaultModelInfo?.inputUsdPer1m).toBeUndefined()
  })

  it('an incompatible-protocol operator is ineligible to be a row default, even when cheapest', () => {
    // The incompatible operator is reachable but unspeakable — making
    // it the auto-pick for a model row would silently route the
    // cold-start chat to a node this client build can't envelope-
    // encode for. So it's filtered out of the default-operator race;
    // a compatible peer wins despite a higher declared price.
    const incompatibleCheap = makeOperator(2n, 'http://incompat.example')
    const compatibleExpensive = makeOperator(7n, 'http://ok.example')
    const out = uniqueModelsFromCatalog([
      {
        operator: incompatibleCheap,
        models: ['m-shared'],
        modelInfos: new Map([['m-shared', { ...PRICED_INFO, inputUsdPer1m: 0.5 }]]),
        builtinTools: [],
        reachability: 'incompatible',
        protoVersion: '10.0',
      },
      makeCatalogRow({
        operator: compatibleExpensive,
        modelInfos: [['m-shared', { ...PRICED_INFO, inputUsdPer1m: 5.0 }]],
      }),
    ])
    expect(out).toHaveLength(1)
    expect(out[0].defaultOperator.id).toBe(7n)
    expect(out[0].defaultModelInfo?.inputUsdPer1m).toBe(5.0)
    expect(out[0].defaultReachability).toBe('ok')
    // The incompatible peer is *kept* in the serving-operators
    // summary (id-ascending) so the hover-card can show the user
    // *why* it's unavailable, with its advertised version threaded
    // through for the "incompatible protocol (v10.0)" label.
    expect(out[0].servingOperators.map((s) => s.operator.id)).toEqual([2n, 7n])
    expect(out[0].servingOperators[0].reachability).toBe('incompatible')
    expect(out[0].servingOperators[0].protoVersion).toBe('10.0')
  })

  it('drops a model row entirely when every serving operator is incompatible', () => {
    // The proxy refuses to dispatch against a node it can't speak to;
    // the picker mirrors that by removing the row from the unique-
    // models list rather than offering an unpickable selection.
    const opA = makeOperator(2n, 'http://incompat-a.example')
    const opB = makeOperator(7n, 'http://incompat-b.example')
    const out = uniqueModelsFromCatalog([
      {
        operator: opA,
        models: ['m-only-incompat'],
        modelInfos: new Map([['m-only-incompat', TEXT_INFO]]),
        builtinTools: [],
        reachability: 'incompatible',
        protoVersion: '10.0',
      },
      {
        operator: opB,
        models: ['m-only-incompat'],
        modelInfos: new Map([['m-only-incompat', TEXT_INFO]]),
        builtinTools: [],
        reachability: 'incompatible',
        protoVersion: '10.0',
      },
    ])
    expect(out).toEqual([])
  })

  it('a priced operator beats an unpriced one regardless of id', () => {
    // The unpriced operator has the smaller id (would win the
    // tiebreaker) but the rule is "priced > unpriced," so the priced
    // one wins outright.
    const unpriced = makeOperator(1n, 'http://unpriced.example')
    const priced = makeOperator(99n, 'http://priced.example')
    const out = uniqueModelsFromCatalog([
      makeCatalogRow({
        operator: unpriced,
        modelInfos: [['m-shared', TEXT_INFO]],
      }),
      makeCatalogRow({
        operator: priced,
        modelInfos: [['m-shared', { ...PRICED_INFO, inputUsdPer1m: 5.0 }]],
      }),
    ])
    expect(out[0].defaultOperator.id).toBe(99n)
  })

  it('preferImageTools: an image-tool-capable operator beats a cheaper toolless one for the row default', () => {
    // The user has the image tools enabled. The cheaper operator
    // does not offer the in-loop tools; the pricier one does. Without the
    // image-tool preference the cheap operator would win the default and
    // clicking the model would silently commit a toolless operator. With
    // it, the tool-capable operator wins despite the higher price.
    const cheapToolless = makeOperator(2n, 'http://cheap.example')
    const pricierWithTools = makeOperator(7n, 'http://tools.example')
    const rows: CatalogRow[] = [
      makeCatalogRow({
        operator: cheapToolless,
        modelInfos: [['m-shared', { ...PRICED_INFO, inputUsdPer1m: 1.0 }]],
      }),
      makeCatalogRow({
        operator: pricierWithTools,
        modelInfos: [
          ['m-shared', { ...PRICED_INFO, inputUsdPer1m: 5.0, imageToolRateMicroUsdc: 100000 }],
        ],
      }),
    ]
    // With the preference off (default), price wins: the cheap toolless
    // operator is the default.
    expect(uniqueModelsFromCatalog(rows)[0].defaultOperator.id).toBe(2n)
    // With it on, the tool-capable operator wins despite costing more.
    const out = uniqueModelsFromCatalog(rows, true)
    expect(out[0].defaultOperator.id).toBe(7n)
    expect(out[0].defaultModelInfo?.imageToolRateMicroUsdc).toBe(100000)
  })

  it('preferImageTools: among image-tool-capable operators, price-then-id still decides', () => {
    // Both operators offer the in-loop tools, so the image-tool axis is a
    // wash and the normal cheapest-then-smallest-id rule resolves it.
    const pricier = makeOperator(2n, 'http://pricier.example')
    const cheaper = makeOperator(7n, 'http://cheaper.example')
    const out = uniqueModelsFromCatalog(
      [
        makeCatalogRow({
          operator: pricier,
          modelInfos: [
            [
              'm-shared',
              { ...PRICED_INFO, inputUsdPer1m: 5.0, imageEditToolRateMicroUsdc: 100000 },
            ],
          ],
        }),
        makeCatalogRow({
          operator: cheaper,
          modelInfos: [
            ['m-shared', { ...PRICED_INFO, inputUsdPer1m: 1.0, imageToolRateMicroUsdc: 100000 }],
          ],
        }),
      ],
      true,
    )
    expect(out[0].defaultOperator.id).toBe(7n)
  })

  it('preferImageTools: pure-text model (no operator offers tools) is unaffected — cheapest still wins', () => {
    const cheap = makeOperator(7n, 'http://cheap.example')
    const expensive = makeOperator(2n, 'http://expensive.example')
    const out = uniqueModelsFromCatalog(
      [
        makeCatalogRow({
          operator: cheap,
          modelInfos: [['m-shared', { ...PRICED_INFO, inputUsdPer1m: 1.5 }]],
        }),
        makeCatalogRow({
          operator: expensive,
          modelInfos: [['m-shared', { ...PRICED_INFO, inputUsdPer1m: 4.0 }]],
        }),
      ],
      true,
    )
    expect(out[0].defaultOperator.id).toBe(7n)
  })

  it('returns an empty list when the catalog is empty', () => {
    expect(uniqueModelsFromCatalog([])).toEqual([])
  })

  it('skips operators whose probe has not yet contributed any models', () => {
    const op = makeOperator(1n, 'http://op.example')
    const probing: CatalogRow = {
      operator: op,
      models: [],
      modelInfos: new Map(),
      builtinTools: [],
      reachability: 'probing',
    }
    expect(uniqueModelsFromCatalog([probing])).toEqual([])
  })

  it('a reachable wildcard operator (empty model list) never becomes a row default', () => {
    // op1 advertises no models but is reachable, so the shared selectTargets
    // treats it as a "serves everything" wildcard and ranks it for every
    // model. With both rates undeclared it ties on price and its smaller id
    // would float it to the front — but it has no ModelInfo for m1, so it must
    // not win the default (that would mean a null defaultModelInfo and an
    // operator absent from servingOperators). The explicit server wins.
    const wildcard = makeCatalogRow({
      operator: makeOperator(1n, 'http://wild.example'),
      modelInfos: [],
    })
    const real = makeCatalogRow({
      operator: makeOperator(2n, 'http://real.example'),
      modelInfos: [['m1', TEXT_INFO]],
    })
    const out = uniqueModelsFromCatalog([wildcard, real])
    expect(out).toHaveLength(1)
    expect(out[0].defaultOperator.id).toBe(2n)
    expect(out[0].defaultModelInfo).not.toBeNull()
    expect(out[0].servingOperators.map((s) => s.operator.id)).toEqual([2n])
  })
})

// --- uniqueModelsFromCatalog favorites (only / order) -------------------
//
// The 4th/5th args are the caller routing favorites (Settings → Model Routing): an
// `only` allowlist when onlyFavorites is true, an `order` preference when false.
// They flow through the same selectTargets the dispatch path uses, so picker and
// dispatch agree on eligibility (see dispatch-candidates.test.ts for the
// dispatch-side coverage).
describe('uniqueModelsFromCatalog — favorites', () => {
  // op1 + op2 both serve m-shared; only op2 serves m-op2only.
  const shared = () => [
    makeCatalogRow({
      operator: makeOperator(1n, 'http://op1.example'),
      modelInfos: [['m-shared', TEXT_INFO]],
    }),
    makeCatalogRow({
      operator: makeOperator(2n, 'http://op2.example'),
      modelInfos: [
        ['m-shared', TEXT_INFO],
        ['m-op2only', TEXT_INFO],
      ],
    }),
  ]

  it('onlyFavorites drops model rows no favorited operator serves', () => {
    // Favorite only op1; op1 serves m-shared but not m-op2only.
    const out = uniqueModelsFromCatalog(shared(), false, favoriteOperatorRefs([1n]), true)
    // m-op2only disappears (no favorite serves it); m-shared survives with op1.
    expect(out.map((r) => r.modelId)).toEqual(['m-shared'])
    expect(out[0].defaultOperator.id).toBe(1n)
  })

  it('onlyFavorites makes a favorited operator the default even when pricier-by-id', () => {
    // Favorite only op2. m-shared's default must be op2 (the favorite), not op1.
    const out = uniqueModelsFromCatalog(shared(), false, favoriteOperatorRefs([2n]), true)
    const shared46 = out.find((r) => r.modelId === 'm-shared')!
    expect(shared46.defaultOperator.id).toBe(2n)
    // m-op2only stays available (op2 serves it and is a favorite).
    expect(out.map((r) => r.modelId)).toEqual(['m-op2only', 'm-shared'])
  })

  it('order (onlyFavorites off) prefers the favorite as default without dropping rows', () => {
    // Favorite op2 but DON'T restrict — every model stays, and m-shared's default
    // becomes op2 (ordered ahead of the otherwise-id-first op1).
    const out = uniqueModelsFromCatalog(shared(), false, favoriteOperatorRefs([2n]), false)
    expect(out.map((r) => r.modelId)).toEqual(['m-op2only', 'm-shared'])
    expect(out.find((r) => r.modelId === 'm-shared')!.defaultOperator.id).toBe(2n)
  })

  it('no favorites is a no-op (default ordering preserved)', () => {
    const out = uniqueModelsFromCatalog(shared(), false, favoriteOperatorRefs([]), true)
    // m-shared's default is the id-first op1, every model present — unchanged.
    expect(out.find((r) => r.modelId === 'm-shared')!.defaultOperator.id).toBe(1n)
    expect(out.map((r) => r.modelId)).toEqual(['m-op2only', 'm-shared'])
  })
})

// --- pickColdStartDefault (deterministic-default across rows) -----------

describe('pickColdStartDefault', () => {
  it('returns null on an empty list', () => {
    expect(pickColdStartDefault([])).toBeNull()
  })

  it('picks the row whose default operator has the lowest declared input price', () => {
    const cheap = makeOperator(7n, 'http://cheap.example')
    const expensive = makeOperator(2n, 'http://expensive.example')
    const middle = makeOperator(5n, 'http://middle.example')
    const rows = uniqueModelsFromCatalog([
      makeCatalogRow({
        operator: expensive,
        modelInfos: [['m-a', { ...PRICED_INFO, inputUsdPer1m: 4.0 }]],
      }),
      makeCatalogRow({
        operator: cheap,
        modelInfos: [['m-b', { ...PRICED_INFO, inputUsdPer1m: 1.5 }]],
      }),
      makeCatalogRow({
        operator: middle,
        modelInfos: [['m-c', { ...PRICED_INFO, inputUsdPer1m: 2.5 }]],
      }),
    ])
    const picked = pickColdStartDefault(rows)
    expect(picked?.modelId).toBe('m-b')
    expect(picked?.defaultOperator.id).toBe(7n)
  })

  it('falls back to smallest registered operator id when input prices tie', () => {
    const a = makeOperator(7n, 'http://a.example')
    const b = makeOperator(2n, 'http://b.example')
    const rows = uniqueModelsFromCatalog([
      makeCatalogRow({
        operator: a,
        modelInfos: [['m-a', { ...PRICED_INFO, inputUsdPer1m: 2.0 }]],
      }),
      makeCatalogRow({
        operator: b,
        modelInfos: [['m-b', { ...PRICED_INFO, inputUsdPer1m: 2.0 }]],
      }),
    ])
    const picked = pickColdStartDefault(rows)
    expect(picked?.defaultOperator.id).toBe(2n)
    expect(picked?.modelId).toBe('m-b')
  })

  it('prefers a priced row over an unpriced row even when the unpriced row has a smaller operator id', () => {
    const unpriced = makeOperator(1n, 'http://unpriced.example')
    const priced = makeOperator(99n, 'http://priced.example')
    const rows = uniqueModelsFromCatalog([
      makeCatalogRow({
        operator: unpriced,
        modelInfos: [['m-unpriced', TEXT_INFO]],
      }),
      makeCatalogRow({
        operator: priced,
        modelInfos: [['m-priced', { ...PRICED_INFO, inputUsdPer1m: 5.0 }]],
      }),
    ])
    const picked = pickColdStartDefault(rows)
    expect(picked?.modelId).toBe('m-priced')
    expect(picked?.defaultOperator.id).toBe(99n)
  })

  it('breaks ties on input price by output price (centralized comparator)', () => {
    // Both rows have inputUsdPer1m: 2.0 but distinct output prices.
    // The centralized comparator continues past input → output before
    // falling through to operator id.
    const op1 = makeOperator(50n, 'http://op1.example')
    const op2 = makeOperator(2n, 'http://op2.example')
    const rows = uniqueModelsFromCatalog([
      makeCatalogRow({
        operator: op1,
        modelInfos: [['m-cheap-out', { ...PRICED_INFO, inputUsdPer1m: 2.0, outputUsdPer1m: 4.0 }]],
      }),
      makeCatalogRow({
        operator: op2,
        modelInfos: [
          ['m-expensive-out', { ...PRICED_INFO, inputUsdPer1m: 2.0, outputUsdPer1m: 12.0 }],
        ],
      }),
    ])
    const picked = pickColdStartDefault(rows)
    // op2 has the smaller operator id but pricier output — output
    // price tiebreaker takes precedence over operator id, so op1's
    // cheaper-output row wins.
    expect(picked?.modelId).toBe('m-cheap-out')
    expect(picked?.defaultOperator.id).toBe(50n)
  })

  it('preferImageTools: picks an image-tool-capable model row over a cheaper text-only one', () => {
    const textOp = makeOperator(1n, 'http://text.example')
    const toolOp = makeOperator(2n, 'http://tool.example')
    const rows = uniqueModelsFromCatalog(
      [
        makeCatalogRow({
          operator: textOp,
          modelInfos: [['m-text', { ...PRICED_INFO, inputUsdPer1m: 1.0 }]],
        }),
        makeCatalogRow({
          operator: toolOp,
          modelInfos: [
            ['m-tool', { ...PRICED_INFO, inputUsdPer1m: 5.0, imageToolRateMicroUsdc: 80_000 }],
          ],
        }),
      ],
      true,
    )
    // Cross-model axis on: the (pricier) image-tool-capable model wins.
    expect(pickColdStartDefault(rows, true)?.modelId).toBe('m-tool')
    // Off: price-ranked, so the cheaper text-only model wins.
    expect(pickColdStartDefault(rows, false)?.modelId).toBe('m-text')
  })
})

// --- specialist de-preference (soft class above price) ------------------

describe('compareUniqueModelRows — domain-specialist de-preference', () => {
  // A cheaper-or-equal non-specialist must win the auto-pick over a specialist
  // tagged with each of the domain-specialist KNOWN_TAGS members. The general
  // row here is also FREE ($0.00) — the specialist can't even win on price.
  it.each(['medical', 'x-ray', 'code'])(
    'a free %s specialist loses the auto-pick to an equally-free general model',
    (tag) => {
      const specialistOp = makeOperator(1n, 'http://specialist.example')
      const generalOp = makeOperator(2n, 'http://general.example')
      const rows = uniqueModelsFromCatalog([
        makeCatalogRow({
          operator: specialistOp,
          modelInfos: [['m-specialist', { ...PRICED_INFO, inputUsdPer1m: 0, tags: [tag] }]],
        }),
        makeCatalogRow({
          operator: generalOp,
          modelInfos: [['m-general', { ...PRICED_INFO, inputUsdPer1m: 0 }]],
        }),
      ])
      const picked = pickColdStartDefault(rows)
      expect(picked?.modelId).toBe('m-general')
    },
  )

  it('the non-specialist class wins even when the specialist is strictly cheaper', () => {
    // Specialist is free; general costs money. Class dominates price.
    const specialistOp = makeOperator(1n, 'http://specialist.example')
    const generalOp = makeOperator(2n, 'http://general.example')
    const rows = uniqueModelsFromCatalog([
      makeCatalogRow({
        operator: specialistOp,
        modelInfos: [['m-specialist', { ...PRICED_INFO, inputUsdPer1m: 0, tags: ['medical'] }]],
      }),
      makeCatalogRow({
        operator: generalOp,
        modelInfos: [['m-general', { ...PRICED_INFO, inputUsdPer1m: 5.0 }]],
      }),
    ])
    expect(pickColdStartDefault(rows)?.modelId).toBe('m-general')
  })

  it('within the non-specialist class, the price→id tiebreak is unchanged', () => {
    // Two non-specialists + one specialist: specialist is dropped to the back,
    // and the two generals still resolve by lowest input price.
    const cheapGeneral = makeOperator(9n, 'http://cheap.example')
    const dearGeneral = makeOperator(2n, 'http://dear.example')
    const specialistOp = makeOperator(1n, 'http://specialist.example')
    const rows = uniqueModelsFromCatalog([
      makeCatalogRow({
        operator: specialistOp,
        modelInfos: [['m-specialist', { ...PRICED_INFO, inputUsdPer1m: 0, tags: ['code'] }]],
      }),
      makeCatalogRow({
        operator: dearGeneral,
        modelInfos: [['m-dear', { ...PRICED_INFO, inputUsdPer1m: 3.0 }]],
      }),
      makeCatalogRow({
        operator: cheapGeneral,
        modelInfos: [['m-cheap', { ...PRICED_INFO, inputUsdPer1m: 1.0 }]],
      }),
    ])
    const picked = pickColdStartDefault(rows)
    expect(picked?.modelId).toBe('m-cheap')
    expect(picked?.defaultOperator.id).toBe(9n)
  })

  it('a catalog of ONLY specialists still resolves (soft, not a filter)', () => {
    const a = makeOperator(7n, 'http://a.example')
    const b = makeOperator(2n, 'http://b.example')
    const rows = uniqueModelsFromCatalog([
      makeCatalogRow({
        operator: a,
        modelInfos: [['m-a', { ...PRICED_INFO, inputUsdPer1m: 4.0, tags: ['medical'] }]],
      }),
      makeCatalogRow({
        operator: b,
        modelInfos: [['m-b', { ...PRICED_INFO, inputUsdPer1m: 1.5, tags: ['x-ray'] }]],
      }),
    ])
    const picked = pickColdStartDefault(rows)
    // Non-empty, and within the all-specialist class price still ranks: m-b wins.
    expect(picked?.modelId).toBe('m-b')
  })

  it('tag matching is case-insensitive', () => {
    const specialistOp = makeOperator(1n, 'http://specialist.example')
    const generalOp = makeOperator(2n, 'http://general.example')
    const rows = uniqueModelsFromCatalog([
      makeCatalogRow({
        operator: specialistOp,
        modelInfos: [['m-specialist', { ...PRICED_INFO, inputUsdPer1m: 0, tags: ['MEDICAL'] }]],
      }),
      makeCatalogRow({
        operator: generalOp,
        modelInfos: [['m-general', { ...PRICED_INFO, inputUsdPer1m: 0 }]],
      }),
    ])
    expect(pickColdStartDefault(rows)?.modelId).toBe('m-general')
  })

  it('preferImageTools wins over the specialist de-preference', () => {
    // An image-tool-capable specialist vs a non-tool non-specialist, image
    // tools ON: the explicit user toggle (step 0) outranks the silent
    // specialist de-preference (step 0.5), so the specialist wins.
    const toolSpecialistOp = makeOperator(1n, 'http://tool-specialist.example')
    const plainGeneralOp = makeOperator(2n, 'http://plain-general.example')
    const rows = uniqueModelsFromCatalog(
      [
        makeCatalogRow({
          operator: toolSpecialistOp,
          modelInfos: [
            [
              'm-tool-specialist',
              {
                ...TEXT_INFO,
                inputUsdPer1m: 5.0,
                imageToolRateMicroUsdc: 80_000,
                tags: ['medical'],
              },
            ],
          ],
        }),
        makeCatalogRow({
          operator: plainGeneralOp,
          modelInfos: [['m-plain-general', { ...PRICED_INFO, inputUsdPer1m: 1.0 }]],
        }),
      ],
      true,
    )
    // Image tools ON: the image-tool-capable specialist wins despite its tag.
    expect(pickColdStartDefault(rows, true)?.modelId).toBe('m-tool-specialist')
    // Image tools OFF: the specialist layer applies, general wins.
    expect(pickColdStartDefault(rows, false)?.modelId).toBe('m-plain-general')
  })

  it('compareUniqueModelRows directly orders non-specialist before specialist at equal price', () => {
    const [specialistRow] = uniqueModelsFromCatalog([
      makeCatalogRow({
        operator: makeOperator(1n, 'http://s.example'),
        modelInfos: [['m-s', { ...PRICED_INFO, inputUsdPer1m: 0, tags: ['code'] }]],
      }),
    ])
    const [generalRow] = uniqueModelsFromCatalog([
      makeCatalogRow({
        operator: makeOperator(2n, 'http://g.example'),
        modelInfos: [['m-g', { ...PRICED_INFO, inputUsdPer1m: 0 }]],
      }),
    ])
    expect(compareUniqueModelRows(generalRow, specialistRow)).toBeLessThan(0)
    expect(compareUniqueModelRows(specialistRow, generalRow)).toBeGreaterThan(0)
  })
})

// The real case this exists for: one operator reaches GLM-5.2 through z.ai's
// hosted API and advertises the short alias "glm-5.2"; another reaches it
// through OpenRouter and advertises the HuggingFace repo id "zai-org/GLM-5.2".
// Both declare the same `source`, neither publishes a weights digest, and they
// used to render as two indistinguishable picker rows.
describe('uniqueModelsFromCatalog — unifyEquivalent', () => {
  const GLM_SOURCE = 'hf:zai-org/GLM-5.2'
  const priced = (
    inputUsd: number,
    outputUsd: number,
    extra: Partial<ModelInfo> = {},
  ): ModelInfo => ({
    inputModalities: ['text'],
    outputModalities: ['text'],
    inputUsdPer1m: inputUsd,
    outputUsdPer1m: outputUsd,
    ...extra,
  })

  it('merges two spellings of one model into a single row, keeping each operator on its OWN wire id', () => {
    const hosted = makeOperator(1n, 'http://zai.example')
    const passthrough = makeOperator(2n, 'http://openrouter.example')
    const rows = [
      makeCatalogRow({
        operator: hosted,
        modelInfos: [['glm-5.2', priced(1.694, 5.324, { source: GLM_SOURCE })]],
      }),
      makeCatalogRow({
        operator: passthrough,
        modelInfos: [['zai-org/GLM-5.2', priced(1.09186, 3.43178, { source: GLM_SOURCE })]],
      }),
    ]

    const out = uniqueModelsFromCatalog(rows, false, [], false, false, true)

    expect(out).toHaveLength(1)
    const row = out[0]!
    expect(row.identityBasis).toBe('source')
    // The cheaper passthrough operator becomes the default, and the row's
    // committed/reserved id is THAT operator's own spelling.
    expect(row.defaultOperator.id).toBe(2n)
    expect(row.modelId).toBe('zai-org/GLM-5.2')
    // Both providers are offered behind the one row, each carrying the wire id
    // it must be reserved under.
    expect(row.servingOperators.map((s) => [s.operator.id, s.modelId])).toEqual([
      [1n, 'glm-5.2'],
      [2n, 'zai-org/GLM-5.2'],
    ])
  })

  it('labels a merged row with the unqualified spelling, so it reads like its siblings', () => {
    // Same model under two spellings. The label must be stable regardless of
    // which provider is currently cheapest, and must read like the rest of the
    // fleet (glm-5.2 next to glm-5 / glm-5-turbo) rather than in the repo's
    // canonical casing.
    const hosted = makeOperator(1n, 'http://zai.example')
    const passthrough = makeOperator(2n, 'http://openrouter.example')
    const out = uniqueModelsFromCatalog(
      [
        makeCatalogRow({
          operator: hosted,
          modelInfos: [['glm-5.2', priced(0.5, 1.0, { source: GLM_SOURCE })]],
        }),
        makeCatalogRow({
          operator: passthrough,
          modelInfos: [['zai-org/GLM-5.2', priced(2.0, 4.0, { source: GLM_SOURCE })]],
        }),
      ],
      false,
      [],
      false,
      false,
      true,
    )

    expect(out).toHaveLength(1)
    expect(out[0]!.modelId).toBe('glm-5.2')
    // The unqualified spelling wins over the repo's "GLM-5.2", so the row sorts
    // AND reads like its lowercase siblings.
    expect(out[0]!.displayModelId).toBe('glm-5.2')
  })

  it('merges a closed-weights frontier model on its canonicalId when no source exists', () => {
    // grok has no HF repo, so neither operator declares a source; the node
    // advertises the whitelist canonical instead. "grok-4.5" and "x-ai/grok-4.5"
    // must collapse to one row on that shared canonical.
    const a = makeOperator(1n, 'http://a.example')
    const b = makeOperator(2n, 'http://b.example')
    const out = uniqueModelsFromCatalog(
      [
        makeCatalogRow({
          operator: a,
          modelInfos: [['grok-4.5', priced(3.0, 15.0, { canonicalId: 'xai/grok-4.5' })]],
        }),
        makeCatalogRow({
          operator: b,
          modelInfos: [['x-ai/grok-4.5', priced(2.5, 12.0, { canonicalId: 'xai/grok-4.5' })]],
        }),
      ],
      false,
      [],
      false,
      false,
      true,
    )

    expect(out).toHaveLength(1)
    expect(out[0]!.identityBasis).toBe('canonical')
    // Labels with the unqualified spelling, so it reads "grok-4.5".
    expect(out[0]!.displayModelId).toBe('grok-4.5')
    expect(out[0]!.servingOperators.map((s) => [s.operator.id, s.modelId])).toEqual([
      [1n, 'grok-4.5'],
      [2n, 'x-ai/grok-4.5'],
    ])
  })

  it('does not merge a sourced peer into a canonical (closed-frontier) group', () => {
    // The canonical tier is closed-weights only: a peer that declares a source is
    // a sourced model and must not ride along on a mere canonical match.
    const a = makeOperator(1n, 'http://a.example')
    const b = makeOperator(2n, 'http://b.example')
    const out = uniqueModelsFromCatalog(
      [
        makeCatalogRow({
          operator: a,
          modelInfos: [['grok-4.5', priced(3.0, 15.0, { canonicalId: 'xai/grok-4.5' })]],
        }),
        makeCatalogRow({
          operator: b,
          modelInfos: [['x-ai/grok-4.5', priced(2.5, 12.0, { source: 'hf:xai/grok-4.5' })]],
        }),
      ],
      false,
      [],
      false,
      false,
      true,
    )
    expect(out).toHaveLength(2)
  })

  it('leaves the two spellings as separate rows when unifyEquivalent is off (the default)', () => {
    const hosted = makeOperator(1n, 'http://zai.example')
    const passthrough = makeOperator(2n, 'http://openrouter.example')
    const rows = [
      makeCatalogRow({
        operator: hosted,
        modelInfos: [['glm-5.2', priced(1.694, 5.324, { source: GLM_SOURCE })]],
      }),
      makeCatalogRow({
        operator: passthrough,
        modelInfos: [['zai-org/GLM-5.2', priced(1.09186, 3.43178, { source: GLM_SOURCE })]],
      }),
    ]
    const out = uniqueModelsFromCatalog(rows)
    expect(out.map((r) => r.modelId)).toEqual(['glm-5.2', 'zai-org/GLM-5.2'])
    expect(out.every((r) => r.identityBasis === 'id')).toBe(true)
  })

  it('merges on a matching weights digest (proof) across different wire ids', () => {
    const a = makeOperator(1n, 'http://a.example')
    const b = makeOperator(2n, 'http://b.example')
    const out = uniqueModelsFromCatalog(
      [
        makeCatalogRow({
          operator: a,
          modelInfos: [['gemma-local', priced(2.0, 4.0, { weightsDigest: 'sha256:abc' })]],
        }),
        makeCatalogRow({
          operator: b,
          modelInfos: [['google/gemma-3-27b', priced(1.0, 2.0, { weightsDigest: 'sha256:abc' })]],
        }),
      ],
      false,
      [],
      false,
      false,
      true,
    )
    expect(out).toHaveLength(1)
    expect(out[0]!.identityBasis).toBe('digest')
    expect(out[0]!.modelId).toBe('google/gemma-3-27b')
  })

  it('never absorbs a bare alias that declares neither a digest nor a source', () => {
    const hosted = makeOperator(1n, 'http://zai.example')
    const mystery = makeOperator(2n, 'http://mystery.example')
    const out = uniqueModelsFromCatalog(
      [
        makeCatalogRow({
          operator: hosted,
          modelInfos: [['glm-5.2', priced(1.0, 2.0, { source: GLM_SOURCE })]],
        }),
        // Same family by name, but no checkable identity — must stay its own row.
        makeCatalogRow({ operator: mystery, modelInfos: [['glm-5.2-clone', priced(0.1, 0.2)]] }),
      ],
      false,
      [],
      false,
      false,
      true,
    )
    expect(out.map((r) => r.modelId).sort()).toEqual(['glm-5.2', 'glm-5.2-clone'])
  })

  it('does not merge a digest-bearing operator with a source-only peer (proof is not diluted by a claim)', () => {
    const proven = makeOperator(1n, 'http://proven.example')
    const claimed = makeOperator(2n, 'http://claimed.example')
    const out = uniqueModelsFromCatalog(
      [
        makeCatalogRow({
          operator: proven,
          modelInfos: [
            ['glm-5.2', priced(1.0, 2.0, { source: GLM_SOURCE, weightsDigest: 'sha256:abc' })],
          ],
        }),
        makeCatalogRow({
          operator: claimed,
          modelInfos: [['zai-org/GLM-5.2', priced(0.5, 1.0, { source: GLM_SOURCE })]],
        }),
      ],
      false,
      [],
      false,
      false,
      true,
    )
    expect(out).toHaveLength(2)
  })

  it('does not relabel a lone sourced model to its repo (only a real merge changes the label)', () => {
    const only = makeOperator(1n, 'http://only.example')
    const out = uniqueModelsFromCatalog(
      [
        makeCatalogRow({
          operator: only,
          modelInfos: [['glm-5.2', priced(1.0, 2.0, { source: GLM_SOURCE })]],
        }),
      ],
      false,
      [],
      false,
      false,
      true,
    )
    expect(out).toHaveLength(1)
    expect(out[0]!.modelId).toBe('glm-5.2')
    expect(out[0]!.displayModelId).toBe('glm-5.2')
    expect(out[0]!.identityBasis).toBe('id')
  })
})

// Identity must be voted by the operators that actually serve a row, not read
// off whichever one is cheapest. These are the regressions that rule prevents.
describe('uniqueModelsFromCatalog — identity is voted, not read from the default operator', () => {
  const GLM_SOURCE = 'hf:zai-org/GLM-5.2'
  const priced = (
    inputUsd: number,
    outputUsd: number,
    extra: Partial<ModelInfo> = {},
  ): ModelInfo => ({
    inputModalities: ['text'],
    outputModalities: ['text'],
    inputUsdPer1m: inputUsd,
    outputUsdPer1m: outputUsd,
    ...extra,
  })
  const unify = (rows: CatalogRow[]) => uniqueModelsFromCatalog(rows, false, [], false, false, true)

  // The rollout window: one z.ai node upgraded (declares the HF source), a
  // sibling not yet upgraded (declares nothing), plus the passthrough peer.
  function rolloutFleet(upgradedPrice: number, silentPrice: number): CatalogRow[] {
    return [
      makeCatalogRow({
        operator: makeOperator(1n, 'http://zai-new.example'),
        modelInfos: [['glm-5.2', priced(upgradedPrice, upgradedPrice, { source: GLM_SOURCE })]],
      }),
      makeCatalogRow({
        operator: makeOperator(2n, 'http://zai-old.example'),
        modelInfos: [['glm-5.2', priced(silentPrice, silentPrice)]],
      }),
      makeCatalogRow({
        operator: makeOperator(3n, 'http://openrouter.example'),
        modelInfos: [['zai-org/GLM-5.2', priced(5, 6, { source: GLM_SOURCE })]],
      }),
    ]
  }

  it('an operator declaring nothing ABSTAINS — it must not veto a merge its peers agree on', () => {
    // Without this, the not-yet-upgraded sibling blocks unification for the
    // entire rollout window — exactly when it is needed.
    const out = unify(rolloutFleet(1, 9))
    expect(out).toHaveLength(1)
    expect(out[0]!.identityBasis).toBe('source')
    expect(out[0]!.servingOperators.map((s) => s.operator.id)).toEqual([1n, 2n, 3n])
  })

  it('identity is price-independent — swapping prices must not merge/split the model', () => {
    // Reading identity off `defaultModelInfo` made this flip: when the silent
    // node was cheapest it became the row's voice and the merge vanished.
    const declaringCheapest = unify(rolloutFleet(1, 9))
    const silentCheapest = unify(rolloutFleet(9, 1))
    expect(silentCheapest).toHaveLength(declaringCheapest.length)
    expect(silentCheapest[0]!.identityBasis).toBe(declaringCheapest[0]!.identityBasis)
    expect(silentCheapest[0]!.displayModelId).toBe(declaringCheapest[0]!.displayModelId)
  })

  it('a peer declaring a DIFFERENT repo withdraws the identity claim (no absorption)', () => {
    const out = unify([
      makeCatalogRow({
        operator: makeOperator(1n, 'http://a.example'),
        modelInfos: [['glm-5.2', priced(1, 2, { source: GLM_SOURCE })]],
      }),
      // Shares the wire id but says it serves something else entirely — it must
      // not end up presented under the zai-org/GLM-5.2 label.
      makeCatalogRow({
        operator: makeOperator(4n, 'http://b.example'),
        modelInfos: [['glm-5.2', priced(9, 9, { source: 'hf:someone/Different' })]],
      }),
      makeCatalogRow({
        operator: makeOperator(3n, 'http://openrouter.example'),
        modelInfos: [['zai-org/GLM-5.2', priced(5, 6, { source: GLM_SOURCE })]],
      }),
    ])
    expect(out.map((r) => r.modelId).sort()).toEqual(['glm-5.2', 'zai-org/GLM-5.2'])
    // The wire-id row makes no HF claim, so it keeps its own label.
    expect(out.find((r) => r.modelId === 'glm-5.2')!.displayModelId).toBe('glm-5.2')
  })

  it('two distinct digests are a real mismatch — never papered over by a shared source', () => {
    const out = unify([
      makeCatalogRow({
        operator: makeOperator(1n, 'http://a.example'),
        modelInfos: [['glm-5.2', priced(1, 2, { source: GLM_SOURCE, weightsDigest: 'd1' })]],
      }),
      makeCatalogRow({
        operator: makeOperator(4n, 'http://b.example'),
        modelInfos: [['glm-5.2', priced(9, 9, { source: GLM_SOURCE, weightsDigest: 'd2' })]],
      }),
      makeCatalogRow({
        operator: makeOperator(3n, 'http://c.example'),
        modelInfos: [['zai-org/GLM-5.2', priced(5, 6, { source: GLM_SOURCE })]],
      }),
    ])
    expect(out).toHaveLength(2)
  })

  it('keeps every spelling of an operator that serves the model under more than one id', () => {
    // op1 advertises BOTH ids; the per-operator collapse keeps one as its
    // representative, so the other must survive in `modelIds` or a selection
    // committed against it silently stops matching its row.
    const out = unify([
      makeCatalogRow({
        operator: makeOperator(1n, 'http://both.example'),
        modelInfos: [
          ['glm-5.2', priced(5, 10, { source: GLM_SOURCE })],
          ['zai-org/GLM-5.2', priced(1, 2, { source: GLM_SOURCE })],
        ],
      }),
      makeCatalogRow({
        operator: makeOperator(2n, 'http://other.example'),
        modelInfos: [['zai-org/GLM-5.2', priced(1, 2, { source: GLM_SOURCE })]],
      }),
    ])
    expect(out).toHaveLength(1)
    const op1 = out[0]!.servingOperators.find((s) => s.operator.id === 1n)!
    expect(op1.modelIds).toEqual(['glm-5.2', 'zai-org/GLM-5.2'])
    // Either spelling resolves the row, so a persisted selection survives.
    expect(rowServesWireId(out[0]!, 'glm-5.2')).toBe(true)
    expect(rowServesWireId(out[0]!, 'zai-org/GLM-5.2')).toBe(true)
  })
})

// Labels drop the publisher org so the list sorts by MODEL, not by who
// published it — the org prefix otherwise files zai-org/GLM-5.2 under "z",
// nowhere near the glm-* models it belongs with.
describe('uniqueModelsFromCatalog — display labels', () => {
  const text = (extra: Partial<ModelInfo> = {}): ModelInfo => ({
    inputModalities: ['text'],
    outputModalities: ['text'],
    inputUsdPer1m: 1,
    outputUsdPer1m: 2,
    ...extra,
  })
  const rowFor = (id: bigint, model: string, extra: Partial<ModelInfo> = {}) =>
    makeCatalogRow({
      operator: makeOperator(id, `http://op${id}.example`),
      modelInfos: [[model, text(extra)]],
    })

  it('strips the publisher org, leaving the list alphabetical AND family-clustered', () => {
    const out = uniqueModelsFromCatalog([
      rowFor(1n, 'google/gemini-2.5-flash'),
      rowFor(2n, 'glm-5-turbo'),
      rowFor(3n, 'openai/gpt-oss-120b'),
      rowFor(4n, 'zai-org/GLM-5.2'),
      rowFor(5n, 'tencent/Hy3'),
    ])
    expect(out.map((r) => r.displayModelId)).toEqual([
      'gemini-2.5-flash',
      'glm-5-turbo',
      'GLM-5.2', // sorts with its family, not under "z"
      'gpt-oss-120b',
      'Hy3',
    ])
    // The wire id — what is committed and reserved — is untouched.
    expect(out.map((r) => r.modelId)).toEqual([
      'google/gemini-2.5-flash',
      'glm-5-turbo',
      'zai-org/GLM-5.2',
      'openai/gpt-oss-120b',
      'tencent/Hy3',
    ])
  })

  it('keeps the org on rows whose bare name collides — and only those rows', () => {
    // A finetune and its base share a bare name; showing both as "Llama-3.1-8B"
    // would be indistinguishable, so those two stay qualified while the
    // unambiguous row beside them still shortens.
    const out = uniqueModelsFromCatalog([
      rowFor(1n, 'meta-llama/Llama-3.1-8B'),
      rowFor(2n, 'unsloth/Llama-3.1-8B'),
      rowFor(3n, 'google/gemini-2.5-flash'),
    ])
    const byModelId = new Map(out.map((r) => [r.modelId, r.displayModelId]))
    expect(byModelId.get('meta-llama/Llama-3.1-8B')).toBe('meta-llama/Llama-3.1-8B')
    expect(byModelId.get('unsloth/Llama-3.1-8B')).toBe('unsloth/Llama-3.1-8B')
    expect(byModelId.get('google/gemini-2.5-flash')).toBe('gemini-2.5-flash')
  })

  it('leaves a bare wire id untouched', () => {
    const out = uniqueModelsFromCatalog([rowFor(1n, 'glm-4.7')])
    expect(out[0]!.displayModelId).toBe('glm-4.7')
  })
})
