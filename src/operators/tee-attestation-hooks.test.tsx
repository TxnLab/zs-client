/* @vitest-environment jsdom */
/*
 * Copyright (c) 2026. TxnLab Inc.
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * The HOOK half of `tee-attestation.ts`, kept apart from the predicate suite
 * because it needs a DOM.
 *
 * These hooks are second expressions of rules the plain functions already
 * state, and two expressions of one rule drift: a call site passing a
 * `TeeBinding` where the node belongs once left the current-verdict arm dead
 * while still compiling, because the binding was structurally a node ref.
 * `TeeNodeRef.mode` closed that hole at the type level, so what these cases
 * guard is the RULE rather than the shape: which arm answers, in which state,
 * and in which direction each one is allowed to be wrong.
 */
import type { TEEStatus } from '@txnlab/zerosignal'
import { act, render, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  __resetTeeAttestationForTests,
  DISPLAY_GRACE_MS,
  recordTeeVerdicts,
  teeBindingFor,
  teeNodeRefFor,
  useTeeAttestation,
  useTeeAttestationVersion,
  useTeeAttestedForDisplay,
} from './tee-attestation.ts'

import { fakeTeeStatus } from '../test/fake-discovery.ts'

const EPHEMERAL = 'age1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqsuqqqq'
const OPERATOR = { id: 42n, nodeId: 1n, baseUrl: 'https://node.example' }

const attested = fakeTeeStatus()
const refused = fakeTeeStatus({
  verified: false,
  failureTag: 'vendor_chain_invalid',
  osImageChecked: false,
  composeReleaseChecked: false,
})
const unrecognized = fakeTeeStatus({ composeReleaseChecked: false })
const unreachable = fakeTeeStatus({
  verified: false,
  failureTag: 'fetch_failed',
  osImageChecked: false,
  composeReleaseChecked: false,
})

const row = (tee: TEEStatus, ephemeralRecipient = EPHEMERAL) => ({
  operator: OPERATOR,
  tee,
  ephemeralRecipient,
})
const binding = (tee: TEEStatus, recipient?: string) => teeBindingFor(row(tee, recipient))!
/** The node with no verdict in hand — what a row whose key dropped out yields. */
const bareRef = { operatorId: 42n, nodeId: 1n, mode: 'dstack-tdx' }

/** Fold one snapshot's verdict in, inside `act` so subscribed hooks flush;
 *  the store notifies on a microtask. */
async function record(tee: TEEStatus, recipient?: string): Promise<void> {
  await act(async () => {
    recordTeeVerdicts([row(tee, recipient)])
    await Promise.resolve()
  })
}

beforeEach(() => {
  __resetTeeAttestationForTests()
  vi.spyOn(console, 'debug').mockImplementation(() => {})
})

afterEach(() => {
  vi.restoreAllMocks()
})

// The catalog folds each snapshot in while it renders, so a subscriber told
// synchronously would update inside another component's render.
describe('recordTeeVerdicts', () => {
  it('tells subscribers after the render that folded the snapshot in', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    function Subscriber() {
      useTeeAttestationVersion()
      return null
    }
    function Folder({ fold }: { fold: boolean }) {
      if (fold) recordTeeVerdicts([row(attested)])
      return null
    }
    const view = render(
      <>
        <Subscriber />
        <Folder fold={false} />
      </>,
    )
    await act(async () => {
      view.rerender(
        <>
          <Subscriber />
          <Folder fold />
        </>,
      )
      await Promise.resolve()
    })
    const whileRendering = error.mock.calls.filter(([msg]) =>
      String(msg).includes('while rendering a different component'),
    )
    expect(whileRendering).toEqual([])
  })
})

describe('useTeeAttestedForDisplay', () => {
  it('turns true in place when a snapshot attests the node, without a re-render from above', async () => {
    const { result } = renderHook(() => useTeeAttestedForDisplay(bareRef, undefined))
    expect(result.current).toBe(false)
    await record(attested)
    expect(result.current).toBe(true)
  })

  // The bug this hook's signature change was made for, asserted at the hook
  // rather than at the predicate: a node that is attested RIGHT NOW must read
  // true, and the arm that reads the current verdict is the one a call site
  // silently disables by passing the binding in the node slot.
  it('reads the current verdict, not only the grace map', async () => {
    // No snapshot folded in: the grace map is empty, so only the live arm can
    // answer.
    const { result } = renderHook(() => useTeeAttestedForDisplay(bareRef, binding(attested)))
    expect(result.current).toBe(true)

    // And past the grace, DERIVED from the constant: a hand-written offset
    // inside it lets the grace answer on its own and leaves the live arm dead.
    await record(attested)
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + DISPLAY_GRACE_MS + 60_000)
    const { result: later } = renderHook(() => useTeeAttestedForDisplay(bareRef, binding(attested)))
    expect(later.current).toBe(true)
  })

  // The rotation window, at the hook: no binding at all, node still listed.
  it('holds through the window where the ephemeral has expired', async () => {
    await record(attested)
    const ref = teeNodeRefFor({ operator: OPERATOR, tee: attested })
    const { result } = renderHook(() => useTeeAttestedForDisplay(ref, undefined))
    expect(result.current).toBe(true)
  })

  it('is false for a node that has never attested, and for no node', () => {
    const { result } = renderHook(() => useTeeAttestedForDisplay(bareRef, binding(unreachable)))
    expect(result.current).toBe(false)
    const { result: none } = renderHook(() => useTeeAttestedForDisplay(undefined, undefined))
    expect(none.current).toBe(false)
  })

  it('goes false when a re-check refuses the node', async () => {
    await record(attested)
    const { result: mounted } = renderHook(() => useTeeAttestedForDisplay(bareRef, undefined))
    expect(mounted.current).toBe(true)

    await record(refused, 'age1rotated')
    // In place, for a badge already on screen...
    expect(mounted.current).toBe(false)
    const { result } = renderHook(() =>
      useTeeAttestedForDisplay(bareRef, binding(refused, 'age1rotated')),
    )
    expect(result.current).toBe(false)
    // ...and it stays false once that binding is gone too.
    const { result: gone } = renderHook(() => useTeeAttestedForDisplay(bareRef, undefined))
    expect(gone.current).toBe(false)
  })
})

describe('useTeeAttestation', () => {
  it('renders `pending` for a node with no verdict in hand, not nothing', () => {
    const { result } = renderHook(() => useTeeAttestation(bareRef, undefined))
    expect(result.current?.status).toBe('pending')
    expect(result.current?.mode).toBe('dstack-tdx')
  })

  it('renders nothing at all for a node with no TEE', () => {
    const { result } = renderHook(() => useTeeAttestation(undefined, undefined))
    expect(result.current).toBeUndefined()
  })

  it('renders the binding’s verdict when there is one', () => {
    const { result } = renderHook(() => useTeeAttestation(bareRef, binding(unrecognized)))
    expect(result.current?.status).toBe('verified')
  })

  // A refusal must not be retracted by a key rotation. Dropping back to a
  // neutral "checking" the moment the binding goes would clear the failure
  // badge off a node that failed, once every rotation.
  it.each([
    ['failed', refused],
    ['verified', unrecognized],
  ])('keeps a %s judgement on screen after the key it was reached under is gone', (want, tee) => {
    const ref = teeNodeRefFor({ operator: OPERATOR, tee })
    const { result } = renderHook(() => useTeeAttestation(ref, undefined))
    expect(result.current?.status).toBe(want)
  })

  // The other direction, which is the one that would be a lie: a PASS is about
  // one ephemeral recipient, so it must not outlive it. Nor is our own gap a
  // judgement to hold.
  it.each([
    ['attested', attested],
    ['unchecked', unreachable],
  ])('does NOT keep an %s state once the binding is gone', (_label, tee) => {
    const ref = teeNodeRefFor({ operator: OPERATOR, tee })
    const { result } = renderHook(() => useTeeAttestation(ref, undefined))
    expect(result.current?.status).toBe('pending')
  })

  // A badge re-renders with the catalog; a fresh `pending` each time would make
  // every consumer that compares by identity think the state moved.
  it('answers the same `pending` object across renders', () => {
    const { result, rerender } = renderHook(() => useTeeAttestation(bareRef, undefined))
    const first = result.current
    rerender()
    expect(result.current).toBe(first)
  })
})

describe('useTeeAttestationVersion', () => {
  // The dep that makes `uniqueModelsFromCatalog` recompute. Without it the
  // picker recomputed only on a catalog cycle, so with "attested nodes only"
  // on it sat empty until the next one after the grace had moved.
  it('moves when a snapshot moves the grace', async () => {
    const { result } = renderHook(() => useTeeAttestationVersion())
    const before = result.current
    await record(attested)
    expect(result.current).toBeGreaterThan(before)
  })

  it('holds still when a snapshot moves nothing', async () => {
    const { result } = renderHook(() => useTeeAttestationVersion())
    const before = result.current
    await record(unreachable)
    expect(result.current).toBe(before)
  })
})
