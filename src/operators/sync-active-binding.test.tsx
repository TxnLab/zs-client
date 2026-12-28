/* @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest'
import { act, cleanup, render, waitFor } from '@testing-library/react'

import { SyncActiveOperatorBinding } from './sync-active-binding'
import {
  __resetActiveOperatorBindingForTests,
  getActiveOperatorBinding,
  getRelayOperators,
  resolveEditRerun,
} from './active-binding'
import { setPrivacyEnabled } from './privacy-config'
import { effectiveRequireTee, setAllowStaging, setOnlyFavorites } from './routing-prefs'
import { __resetAutoModeMirrorForTests, getAutoModeMirror } from './auto-mode-binding'
import type { UniqueModelRow } from './catalog'
import type { RoutableNode } from '../algorand/operators'
import type { ModelInfo } from '../stream/operator-details'
import { fakeOperator, fakeTeeStatus, seedDiscovery } from '../test/fake-discovery'

vi.mock('../auth/session-provider.tsx', () => ({
  useSession: () => fakeSession,
}))

// Operator ids this browser has "attested", for the pinned-selection cases.
//
// ONLY `isTeeAttestedOrRechecking` — the DISPLAY predicate — is stubbed; the
// strict `isTeeAttested` stays real, and the attested fixtures below carry a
// pass without the measurement checks, so it reads false for them. A mirror path
// that reached for the routing predicate therefore fails loudly rather than
// quietly asserting the wrong gate.
let fakeAttestedOperatorIds = new Set<bigint>()
vi.mock('./tee-attestation.ts', async () => {
  const actual =
    await vi.importActual<typeof import('./tee-attestation.ts')>('./tee-attestation.ts')
  return {
    ...actual,
    isTeeAttestedOrRechecking: (ref?: { operatorId: bigint }) =>
      ref !== undefined && fakeAttestedOperatorIds.has(ref.operatorId),
  }
})

// Mutable affordability stub: most tests cover the resolver's binding write and
// treat every model as affordable, but the freeOnly cases drive it per-test.
// The `mock`-prefixed name lets the hoisted vi.mock factory reference it.
const mockAffordability = {
  spendableMicroUsdc: null as bigint | null,
  feeBps: null as number | null,
  isAffordable: (_info: ModelInfo | null | undefined): boolean => true,
  freeOnly: false,
}
function setMockAffordability(next: Partial<typeof mockAffordability>): void {
  Object.assign(mockAffordability, next)
}
function resetMockAffordability(): void {
  mockAffordability.spendableMicroUsdc = null
  mockAffordability.feeBps = null
  mockAffordability.isAffordable = () => true
  mockAffordability.freeOnly = false
}
vi.mock('../chat/model-affordability.ts', () => ({
  useAffordability: () => mockAffordability,
}))

// Feed resolveRoute controlled unique-model rows directly, so each case names
// the exact rows the resolver sees. Keeps `useSelectedModel` /
// `compareUniqueModelRows` / `rowMatchesRouteFamily` real.
const mockUniqueModels: {
  rows: UniqueModelRow[]
  attestedRows: UniqueModelRow[]
  isLoading: boolean
  hasResolvedOnce: boolean
  isProbingOperators: boolean
  error: unknown
} = {
  rows: [],
  attestedRows: [],
  isLoading: false,
  hasResolvedOnce: true,
  isProbingOperators: false,
  error: null,
}
vi.mock('./catalog.ts', async () => {
  const actual = await vi.importActual<typeof import('./catalog.ts')>('./catalog.ts')
  return { ...actual, useUniqueModels: () => mockUniqueModels }
})

interface FakeSession {
  warmRecord: {
    selectedOperatorId: bigint | null
    selectedModelId: string | null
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

/** Operator 7 serving glm-4.6, with a TEE verdict that passed without the
 *  guest-image check: attested for display (through the stub), never for
 *  routing. */
function teeNode7() {
  return fakeOperator({
    id: 7,
    serves: ['glm-4.6'],
    tee: fakeTeeStatus({ osImageChecked: false }),
  })
}

// Build a single UniqueModelRow for the freeOnly resolver cases: a model id, its
// default operator, and a ModelInfo (text by default; override for a paid or
// image-output model).
function uniqueRow(modelId: string, info: Partial<ModelInfo>, opId = 7n): UniqueModelRow {
  const operator = makeOperator(opId, `http://op${opId}.example`)
  const defaultModelInfo: ModelInfo = {
    inputModalities: ['text'],
    outputModalities: ['text'],
    ...info,
  }
  return {
    modelId,
    displayModelId: modelId,
    identityBasis: 'id',
    defaultOperator: operator,
    defaultModelInfo,
    defaultBuiltinTools: [],
    defaultReachability: 'ok',
    servingOperators: [
      {
        operator,
        modelId,
        modelIds: [modelId],
        modelInfo: defaultModelInfo,
        reachability: 'ok',
        builtinTools: [],
      },
    ],
    weightsMismatch: false,
    teeAttestedOnly: false,
  }
}

describe('<SyncActiveOperatorBinding>', () => {
  beforeEach(() => {
    __resetActiveOperatorBindingForTests()
    __resetAutoModeMirrorForTests()
    resetMockAffordability()
    mockUniqueModels.rows = []
    mockUniqueModels.attestedRows = []
    fakeAttestedOperatorIds = new Set()
  })

  afterEach(() => {
    cleanup()
    __resetActiveOperatorBindingForTests()
    __resetAutoModeMirrorForTests()
    resetMockAffordability()
    mockUniqueModels.rows = []
    mockUniqueModels.attestedRows = []
    fakeAttestedOperatorIds = new Set()
    setOnlyFavorites(false)
  })

  // The relay pool is the privacy-gated half of the sync effect: this component
  // is its only production writer, so "who fills it, and when does it empty"
  // is answered here or nowhere. Env baseline is VITE_ZS_PRIVACY='false', so a
  // fresh device inherits privacy OFF unless a test pins the override on.
  describe('relay pool (privacy-gated)', () => {
    function renderWithOperator() {
      seedDiscovery([fakeOperator({ id: 7, serves: ['glm-4.6'] })])
      fakeSession = {
        warmRecord: { selectedOperatorId: 7n, selectedModelId: 'glm-4.6' },
        setSelectedModel: vi.fn(),
      }
      return render(<SyncActiveOperatorBinding />)
    }

    it('stays empty while privacy is off, so no hop is ever computed', async () => {
      renderWithOperator()
      await waitFor(() => expect(getActiveOperatorBinding()).not.toBeNull())
      expect(getRelayOperators()).toEqual([])
    })

    it('fills from the full catalog when privacy is on', async () => {
      setPrivacyEnabled(true)
      renderWithOperator()
      await waitFor(() => expect(getRelayOperators().length).toBe(1))
      expect(getRelayOperators()[0]!.id).toBe(7)
    })

    it('clears the pool the moment privacy is flipped off', async () => {
      setPrivacyEnabled(true)
      renderWithOperator()
      await waitFor(() => expect(getRelayOperators().length).toBe(1))

      // No catalog tick in between — the flip alone must drain the pool, or a
      // user turning privacy off keeps relaying until the next cycle.
      act(() => setPrivacyEnabled(false))
      await waitFor(() => expect(getRelayOperators()).toEqual([]))
    })

    it('refills on an off→on flip without waiting for a catalog tick', async () => {
      renderWithOperator()
      await waitFor(() => expect(getActiveOperatorBinding()).not.toBeNull())
      expect(getRelayOperators()).toEqual([])

      act(() => setPrivacyEnabled(true))
      await waitFor(() => expect(getRelayOperators().length).toBe(1))
    })

    // Production traffic stays off a node its operator is still testing,
    // forwarded or served, as in the SDK's own pool.
    it('holds staging nodes out until the user allows them, and lets them in at once', async () => {
      setPrivacyEnabled(true)
      seedDiscovery([
        fakeOperator({ id: 7, serves: ['glm-4.6'] }),
        fakeOperator({ id: 8, staging: true }),
      ])
      fakeSession = {
        warmRecord: { selectedOperatorId: 7n, selectedModelId: 'glm-4.6' },
        setSelectedModel: vi.fn(),
      }
      render(<SyncActiveOperatorBinding />)
      await waitFor(() => expect(getRelayOperators().map((o) => o.id)).toEqual([7]))

      act(() => setAllowStaging(true))
      expect(getRelayOperators().map((o) => o.id)).toEqual([7, 8])
    })
  })

  it('writes the resolved binding into the module-level seam when the selection is ready', async () => {
    const op = fakeOperator({ id: 7, serves: ['glm-4.6'] })
    seedDiscovery([op])
    fakeSession = {
      warmRecord: { selectedOperatorId: 7n, selectedModelId: 'glm-4.6' },
      setSelectedModel: vi.fn(),
    }

    render(<SyncActiveOperatorBinding />)

    await waitFor(() => {
      const binding = getActiveOperatorBinding()
      expect(binding).not.toBeNull()
      expect(binding!.operatorId).toBe(7n)
      expect(binding!.modelId).toBe('glm-4.6')
      expect(binding!.baseUrl).toBe(op.baseUrl)
    })
  })

  it('clears the binding when the selection is stale (operator vanished from catalog)', async () => {
    seedDiscovery([])
    fakeSession = {
      warmRecord: { selectedOperatorId: 99n, selectedModelId: 'm-x' },
      setSelectedModel: vi.fn(),
    }

    render(<SyncActiveOperatorBinding />)

    await waitFor(() => {
      expect(getActiveOperatorBinding()).toBeNull()
    })
  })

  // THE MIRROR IS READ DIRECTLY by conversation compaction and by every dispatch
  // fallback, none of which go through `resolveDispatchCandidates` — so it is the
  // one place a per-selection attestation pin has to hold on its own. A null
  // mirror refuses the turn with a message; an unattested one sends the prompt.
  it('refuses to mirror a pinned selection whose node is not attested', async () => {
    seedDiscovery([fakeOperator({ id: 7, serves: ['glm-4.6'] })])
    fakeSession = {
      warmRecord: { selectedOperatorId: 7n, selectedModelId: 'glm-4.6', selectedRequireTee: true },
      setSelectedModel: vi.fn(),
    }

    render(<SyncActiveOperatorBinding />)

    // Settle discovery first, so "null" is the constraint's answer and not
    // unresolved loading state — the same reason the null-id case below does it.
    for (let i = 0; i < 8; i++) await Promise.resolve()
    await waitFor(() => {
      expect(getActiveOperatorBinding()).toBeNull()
    })
  })

  // THE ONLY CARRIER of a per-selection pin into dispatch. The mirror is handed
  // to `resolveDispatchCandidates` as `selected`, where `effectiveRequireTee`
  // reads this field to arm five gates; with the global preference off, a mirror
  // that dropped it would leave the badge and the pin on screen while every send,
  // failover and Auto cascade routed freely to unattested nodes — decorative, with
  // no banner saying so.
  it('carries the pin into the mirror for an attested selection', async () => {
    fakeAttestedOperatorIds = new Set([7n])
    seedDiscovery([teeNode7()])
    fakeSession = {
      warmRecord: { selectedOperatorId: 7n, selectedModelId: 'glm-4.6', selectedRequireTee: true },
      setSelectedModel: vi.fn(),
    }

    render(<SyncActiveOperatorBinding />)

    await waitFor(() => {
      expect(getActiveOperatorBinding()?.operatorId).toBe(7n)
    })
    expect(getActiveOperatorBinding()!.requireTee).toBe(true)
    // Read the way dispatch reads it, with the global preference OFF — the pin has
    // to be sufficient on its own, which is the whole point of the OR.
    expect(effectiveRequireTee(getActiveOperatorBinding())).toBe(true)
  })

  // The favorites re-point REWRITES the operator, and the binding it produces is
  // read directly by conversation compaction and by the single-attempt fallback —
  // neither goes through `resolveDispatchCandidates`, so the pin's strict gates
  // never see it. Both halves are asserted: which node it binds, and that the
  // binding still says it is pinned.
  it('re-points a pinned selection to an ATTESTED favorite, pin intact', async () => {
    fakeAttestedOperatorIds = new Set([7n])
    setOnlyFavorites(true)
    seedDiscovery([teeNode7()])
    // The unrestricted list offers a CHEAPER unattested favorite for the same
    // model; only the attested view offers operator 7. Sourcing the re-point from
    // the wrong list therefore binds a different operator id, never the same one
    // by luck.
    mockUniqueModels.rows = [uniqueRow('glm-4.6', {}, 9n)]
    mockUniqueModels.attestedRows = [uniqueRow('glm-4.6', {}, 7n)]
    fakeSession = {
      warmRecord: { selectedOperatorId: 7n, selectedModelId: 'glm-4.6', selectedRequireTee: true },
      setSelectedModel: vi.fn(),
    }

    render(<SyncActiveOperatorBinding />)

    await waitFor(() => {
      expect(getActiveOperatorBinding()).not.toBeNull()
    })
    expect(getActiveOperatorBinding()!.operatorId).toBe(7n)
    expect(getActiveOperatorBinding()!.requireTee).toBe(true)
  })

  // Read when an image-viewer edit runs again. The edit has no failover and so
  // no gate of its own: an attested-only one has to bind an attested editor here.
  it('mirrors where an image-viewer edit runs again, and clears it on unmount', async () => {
    seedDiscovery([fakeOperator({ id: 7, serves: ['glm-4.6'] })])
    const editor: Partial<ModelInfo> = { outputModalities: ['image'], servesImageEdit: true }
    mockUniqueModels.rows = [uniqueRow('flux-edit', editor, 9n)]
    mockUniqueModels.attestedRows = [uniqueRow('flux-edit', editor, 8n)]
    fakeSession = {
      warmRecord: { selectedOperatorId: 7n, selectedModelId: 'glm-4.6' },
      setSelectedModel: vi.fn(),
    }

    const { unmount } = render(<SyncActiveOperatorBinding />)

    await waitFor(() => expect(resolveEditRerun(false)?.operatorId).toBe(9n))
    expect(resolveEditRerun(true)).toMatchObject({ operatorId: 8n, requireTee: true })
    unmount()
    expect(resolveEditRerun(false)).toBeNull()
  })

  // The control: the identical fleet and selection mirror fine unpinned, so the
  // refusal above is the pin talking rather than a fixture that never resolved.
  it('mirrors the same selection when it carries no pin', async () => {
    seedDiscovery([fakeOperator({ id: 7, serves: ['glm-4.6'] })])
    fakeSession = {
      warmRecord: { selectedOperatorId: 7n, selectedModelId: 'glm-4.6' },
      setSelectedModel: vi.fn(),
    }

    render(<SyncActiveOperatorBinding />)

    await waitFor(() => {
      expect(getActiveOperatorBinding()?.operatorId).toBe(7n)
    })
    // And it carries the posture, not merely a destination — the fallbacks read
    // `requireTee` off whatever binding they are handed.
    expect(getActiveOperatorBinding()!.requireTee).toBe(false)
  })

  it('clears the binding when either id is null', async () => {
    seedDiscovery([fakeOperator({ id: 3, serves: ['m-x'] })])
    fakeSession = {
      warmRecord: { selectedOperatorId: 3n, selectedModelId: null },
      setSelectedModel: vi.fn(),
    }

    render(<SyncActiveOperatorBinding />)

    // Give discovery a chance to settle so we know the absence of a binding
    // isn't just unresolved-loading state.
    for (let i = 0; i < 8; i++) await Promise.resolve()
    await waitFor(() => {
      expect(getActiveOperatorBinding()).toBeNull()
    })
  })

  describe('resolveRoute for a $0 trial user (freeOnly)', () => {
    // Paid models declare an input price or an image rate; the free model does
    // not. Mirror the real affordability rule (free at $0).
    const freeAtZero = (info: ModelInfo | null | undefined): boolean =>
      !info?.inputUsdPer1m && !info?.imageRateMicroUsdc

    const imageInfo: Partial<ModelInfo> = {
      outputModalities: ['image'],
      imageRateMicroUsdc: 100_000,
      servesImageGen: true,
    }

    // The resolver reads from the mounted mirror; a valid warm selection lets
    // the component mount cleanly (the selection itself doesn't drive resolveRoute).
    function mountWithSelection() {
      fakeSession = {
        warmRecord: { selectedOperatorId: 7n, selectedModelId: 'free-text' },
        setSelectedModel: vi.fn(),
      }
      seedDiscovery([])
      render(<SyncActiveOperatorBinding />)
    }

    it('text route resolves to the free text model, never a paid one', async () => {
      mockUniqueModels.rows = [
        uniqueRow('free-text', {}),
        uniqueRow('paid-text', { inputUsdPer1m: 5 }, 8n),
      ]
      setMockAffordability({ freeOnly: true, spendableMicroUsdc: 0n, isAffordable: freeAtZero })
      mountWithSelection()

      await waitFor(() => {
        const resolved = getAutoModeMirror().resolveRoute('text-general')
        expect(resolved).not.toBeNull()
        expect(resolved!.binding.modelId).toBe('free-text')
      })
    })

    it('image route resolves to null (blocked) when only a paid image model exists', async () => {
      mockUniqueModels.rows = [uniqueRow('free-text', {}), uniqueRow('paid-flux', imageInfo, 8n)]
      setMockAffordability({ freeOnly: true, spendableMicroUsdc: 0n, isAffordable: freeAtZero })
      mountWithSelection()

      // The text route resolves (free-text) while the image route blocks — so a
      // null image resolution is the block, not unresolved-loading state.
      await waitFor(() => {
        expect(getAutoModeMirror().resolveRoute('text-general')).not.toBeNull()
      })
      expect(getAutoModeMirror().resolveRoute('image-generation-new')).toBeNull()
    })

    it('non-freeOnly keeps the paid image model (soft fallback)', async () => {
      mockUniqueModels.rows = [uniqueRow('paid-flux', imageInfo)]
      // Funded but can't afford this turn: freeOnly false → soft fallback intact.
      setMockAffordability({ freeOnly: false, spendableMicroUsdc: 1n, isAffordable: () => false })
      mountWithSelection()

      await waitFor(() => {
        const resolved = getAutoModeMirror().resolveRoute('image-generation-new')
        expect(resolved).not.toBeNull()
        expect(resolved!.binding.modelId).toBe('paid-flux')
      })
    })
  })

  it('clears the binding on unmount so a route switch leaks no destination', async () => {
    seedDiscovery([fakeOperator({ id: 1, serves: ['m-x'] })])
    fakeSession = {
      warmRecord: { selectedOperatorId: 1n, selectedModelId: 'm-x' },
      setSelectedModel: vi.fn(),
    }

    const view = render(<SyncActiveOperatorBinding />)
    await waitFor(() => {
      expect(getActiveOperatorBinding()).not.toBeNull()
    })
    view.unmount()
    expect(getActiveOperatorBinding()).toBeNull()
  })
})
