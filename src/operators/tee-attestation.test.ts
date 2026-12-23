import { fetchFailedStatus, type TEEStatus } from '@txnlab/zerosignal'
import type { Verdict } from '@txnlab/zerosignal/tee'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  __reloadTeeAttestationForTests,
  __resetTeeAttestationForTests,
  DISPLAY_GRACE_MS,
  PERSIST_KEY_FOR_TESTS,
  attestedUpstreamHost,
  connectorVerdictForNode,
  connectorVerdictQualifies,
  isTeeAttested,
  isTeeAttestedOrRechecking,
  passthroughBasis,
  phalaNodeInfoUrl,
  phalaTrustCenterUrl,
  recordTeeVerdicts,
  teeAttestation,
  teeBindingFor,
  teeConnectorVerdict,
  teeMeasurementChecked,
  teeNodeRefFor,
  teeSealedToModelEnclaves,
  teeUpstreamAppraised,
  teeVerdictPosture,
  waitForConnectorVerdict,
  type TeeNodeRef,
} from './tee-attestation.ts'
import { getCatalogSnapshot, setCatalogSnapshot } from './catalog-snapshot.ts'

import { fakeOperator, fakeRows, fakeTeeStatus } from '../test/fake-discovery.ts'
import { teeVerdict as verdict } from '../test/tee-verdict.ts'

const EPHEMERAL = 'age1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqsuqqqq'
const OPERATOR = { id: 42n, nodeId: 1n, baseUrl: 'https://node.example' }

/**
 * The status the registry files for a verdict, as the SDK's
 * `probeAttestation` builds it: the two reference checks lifted out of the
 * detail, the rest carried.
 */
function filed(v: Verdict = verdict()): TEEStatus {
  const checks = v.detail?.measurementChecks
  return fakeTeeStatus({
    attestedAt: v.attestedAt,
    verifierId: v.verifierId,
    verified: v.pass,
    failureTag: v.failureTag,
    osImageChecked: checks?.osImage === true,
    composeReleaseChecked: checks?.composeRelease === true,
    ...(v.attestedModelIds !== undefined && { attestedModelIds: v.attestedModelIds }),
    ...(v.upstreamCarveOuts !== undefined && { upstreamCarveOuts: v.upstreamCarveOuts }),
    ...(v.upstreamAppraised === true && { upstreamAppraised: true as const }),
    ...(v.sealedToModelEnclaves === true && { sealedToModelEnclaves: true as const }),
    ...(v.detail !== undefined && { detail: v.detail }),
  })
}

/** What a 503, a dropped connection or an unreadable body files as. */
const unreachable = (): TEEStatus => fetchFailedStatus({ mode: 'dstack-tdx' })
const noCollateral = (): TEEStatus =>
  filed(verdict({ pass: false, failureTag: 'collateral_unreachable' }))

/** The structural row `catalog.ts` hands to every reader here; a null
 *  recipient is a row whose ephemeral has dropped out. */
function rowWith(tee: TEEStatus | undefined, ephemeralRecipient: string | null = EPHEMERAL) {
  return {
    operator: OPERATOR,
    ...(tee !== undefined && { tee }),
    ...(ephemeralRecipient !== null && { ephemeralRecipient }),
  }
}

function bindingWith(tee: TEEStatus, recipient: string = EPHEMERAL) {
  return teeBindingFor(rowWith(tee, recipient))!
}

/** The same node, minus the rotating key — what a display question keys off. */
function nodeRef(): TeeNodeRef {
  return { operatorId: 42n, nodeId: 1n, mode: 'dstack-tdx' }
}

/** One discovery snapshot's worth of verdicts, folded into the grace. */
function record(tee: TEEStatus, recipient?: string, now?: number): void {
  recordTeeVerdicts([rowWith(tee, recipient)], now)
}

beforeEach(() => {
  __resetTeeAttestationForTests()
  vi.spyOn(console, 'debug').mockImplementation(() => {})
})

afterEach(() => {
  setCatalogSnapshot([])
  vi.restoreAllMocks()
})

// Both read a verdict's detail, which the SDK fills only on a pass; the pass
// conjunct keeps them right for a verdict built any other way.
describe('verdict readers', () => {
  const posture = { plaintext_terminates: 'in_enclave' }
  const refused = verdict({ pass: false, checks: {}, posture })

  it('never calls a refusal measurement-checked', () => {
    expect(teeMeasurementChecked(refused)).toBe(false)
    expect(teeMeasurementChecked(verdict())).toBe(true)
  })

  it('reads no posture off a refusal', () => {
    expect(teeVerdictPosture(refused)).toBeUndefined()
    expect(teeVerdictPosture(verdict({ posture }))).toEqual(posture)
  })
})

// A payer's console is the only place that says why a node lost its badge. The
// SDK warns on the refusal itself; this names the badge's change, once.
describe('the status-change log', () => {
  it('names each change and its failure tag once, and never the key', () => {
    const debug = vi.mocked(console.debug)
    record(filed())
    expect(debug).toHaveBeenCalledOnce()
    expect(debug.mock.calls[0]![0]).toContain('unknown → attested')

    record(filed())
    expect(debug).toHaveBeenCalledOnce()

    record(filed(verdict({ pass: false, failureTag: 'measurement_mismatch' })), 'age1rotated')
    expect(debug).toHaveBeenCalledTimes(2)
    const line = String(debug.mock.calls[1]![0])
    expect(line).toContain('attested → failed (measurement_mismatch)')
    expect(line).toContain('operator 42 node 1')
    expect(line).not.toContain('age1')
  })
})

describe('teeBindingFor', () => {
  it('projects a row that carries a verdict', () => {
    const tee = filed()
    expect(teeBindingFor(rowWith(tee))).toEqual({
      operatorId: 42n,
      nodeId: 1n,
      baseUrl: 'https://node.example',
      mode: 'dstack-tdx',
      ephemeralRecipient: EPHEMERAL,
      status: tee,
    })
  })

  // The shape the catalog really hands over, from an SDK operator.
  it('projects a catalog row built from a registry operator', () => {
    const tee = filed()
    const [row] = fakeRows([fakeOperator({ id: 42, nodeId: 3, tee })])
    expect(teeBindingFor(row!)).toMatchObject({
      operatorId: 42n,
      nodeId: 3n,
      ephemeralRecipient: 'age1fake42x3',
      status: tee,
    })
  })

  it('yields nothing for a node with no verdict', () => {
    expect(teeBindingFor(rowWith(undefined))).toBeUndefined()
  })

  // The verdict is about the recipient the probe verified. A row without one —
  // an expired ephemeral, dropped until the next probe — describes "not
  // re-probed yet", and a binding would make that read as a judgement.
  it('yields nothing when the verified ephemeral is not in hand', () => {
    expect(teeBindingFor(rowWith(filed(), null))).toBeUndefined()
    expect(teeBindingFor(rowWith(filed(), ''))).toBeUndefined()
  })

  // The asymmetry that makes the display grace possible: the same missing key
  // that correctly voids a BINDING must not void the NODE, or a display
  // predicate has nothing to be graceful about.
  it('teeNodeRefFor survives the missing ephemeral that voids the binding', () => {
    const tee = filed()
    expect(teeNodeRefFor(rowWith(tee, null))).toEqual({ ...nodeRef(), status: tee })
    expect(teeNodeRefFor(rowWith(undefined))).toBeUndefined()
  })
})

// SPEC § 3c's conditions for showing `upstream_attested`, as far as the status
// carries them.
describe('teeUpstreamAppraised', () => {
  const appraised = (over: Partial<TEEStatus> = {}) =>
    fakeTeeStatus({ upstreamAppraised: true, ...over })

  it('holds for a passing verdict that appraised its upstream and concedes nothing', () => {
    expect(teeUpstreamAppraised(undefined, bindingWith(appraised()))).toBe(true)
    expect(teeUpstreamAppraised({ ...nodeRef(), status: appraised() })).toBe(true)
    // An empty list is no concession.
    expect(teeUpstreamAppraised(undefined, bindingWith(appraised({ upstreamCarveOuts: [] })))).toBe(
      true,
    )
  })

  it('fails on each missing condition', () => {
    expect(teeUpstreamAppraised(undefined, bindingWith(fakeTeeStatus()))).toBe(false)
    expect(teeUpstreamAppraised(undefined, bindingWith(appraised({ verified: false })))).toBe(false)
    // A pass on unpublished software is not attested, here as for routing.
    expect(
      teeUpstreamAppraised(undefined, bindingWith(appraised({ composeReleaseChecked: false }))),
    ).toBe(false)
    expect(
      teeUpstreamAppraised(
        undefined,
        bindingWith(appraised({ upstreamCarveOuts: ['root_backdoor_env:DSTACK_ROOT_PUBLIC_KEY'] })),
      ),
    ).toBe(false)
    // A grace holds the node but no verdict: pending is not passed.
    expect(teeUpstreamAppraised(nodeRef())).toBe(false)
    expect(teeUpstreamAppraised(undefined)).toBe(false)
  })

  // The binding's status is the fresher one, so it decides over the held one.
  it('reads the binding before the held status', () => {
    const held = { ...nodeRef(), status: appraised() }
    expect(teeUpstreamAppraised(held, bindingWith(fakeTeeStatus()))).toBe(false)
    expect(
      teeUpstreamAppraised({ ...nodeRef(), status: fakeTeeStatus() }, bindingWith(appraised())),
    ).toBe(true)
  })
})

describe('teeSealedToModelEnclaves', () => {
  const sealed = (over: Partial<TEEStatus> = {}) =>
    fakeTeeStatus({ upstreamAppraised: true, sealedToModelEnclaves: true, ...over })

  it('holds when the verdict says the checked enclave runs the model', () => {
    expect(teeSealedToModelEnclaves(undefined, bindingWith(sealed()))).toBe(true)
    expect(teeSealedToModelEnclaves({ ...nodeRef(), status: sealed() })).toBe(true)
  })

  it('fails without that fact, or without what the tier itself needs', () => {
    const front = fakeTeeStatus({ upstreamAppraised: true })
    expect(teeSealedToModelEnclaves(undefined, bindingWith(front))).toBe(false)
    expect(teeSealedToModelEnclaves(undefined, bindingWith(sealed({ verified: false })))).toBe(
      false,
    )
    expect(
      teeSealedToModelEnclaves(undefined, bindingWith(sealed({ upstreamCarveOuts: ['debug'] }))),
    ).toBe(false)
    expect(teeSealedToModelEnclaves(nodeRef())).toBe(false)
  })

  it('reads the binding before the held status', () => {
    const held = { ...nodeRef(), status: sealed() }
    const front = bindingWith(fakeTeeStatus({ upstreamAppraised: true }))
    expect(teeSealedToModelEnclaves(held, front)).toBe(false)
  })
})

// A reload boots from a saved catalog that keeps no verdict, and a cycle that
// missed the node leaves it with none. The grace is what still names the node
// for the display predicate then, and only a node that attested earns one.
describe('teeNodeRefFor without a verdict on the row', () => {
  const T = 1_800_000_000_000
  const bare = () => rowWith(undefined, null)

  it('names the node while its display grace is live', () => {
    record(filed(), EPHEMERAL, T)
    expect(teeNodeRefFor(bare(), T + DISPLAY_GRACE_MS - 1)).toEqual(nodeRef())
  })

  it('names nothing once the grace has lapsed', () => {
    record(filed(), EPHEMERAL, T)
    expect(teeNodeRefFor(bare(), T + DISPLAY_GRACE_MS)).toBeUndefined()
  })

  it('names nothing for a node that never attested', () => {
    record(noCollateral(), EPHEMERAL, T)
    expect(teeNodeRefFor(bare(), T + 1)).toBeUndefined()
  })

  it('names nothing after a refusal erased the grace', () => {
    record(filed(), EPHEMERAL, T)
    record(filed(verdict({ pass: false, failureTag: 'measurement_mismatch' })), EPHEMERAL, T + 1)
    expect(teeNodeRefFor(bare(), T + 2)).toBeUndefined()
  })

  // The mode is display copy, kept in memory only: the persisted record holds
  // node ids and a time, nothing an operator wrote.
  it('remembers the last mode in this tab, and none after a reload', () => {
    record({ ...filed(), mode: 'nvidia-cc' }, EPHEMERAL)
    expect(teeNodeRefFor(bare())?.mode).toBe('nvidia-cc')

    __reloadTeeAttestationForTests()
    const ref = teeNodeRefFor(bare())
    expect(ref).toEqual({ operatorId: 42n, nodeId: 1n, mode: '' })
  })

  // The two predicates must part here: the row stays on screen through the
  // grace, and nothing may be sealed to it.
  it('holds the row for display through the grace while routing refuses it', () => {
    record(filed(), EPHEMERAL, T)
    const row = bare()
    const now = T + DISPLAY_GRACE_MS - 1
    expect(isTeeAttestedOrRechecking(teeNodeRefFor(row, now), undefined, now)).toBe(true)
    expect(isTeeAttested(teeBindingFor(row))).toBe(false)

    const lapsed = T + DISPLAY_GRACE_MS
    expect(isTeeAttestedOrRechecking(teeNodeRefFor(row, lapsed), undefined, lapsed)).toBe(false)
  })
})

describe('the state a status reads as', () => {
  it('carries the registry’s verdict through unchanged', () => {
    const v = verdict({
      attestedAt: 1_700_000_000_000,
      attestedModelIds: ['glm-4.6'],
      measurements: { appId: 'ab522d752817db3b2daa533315b8b1b97f179e6a' },
      posture: { plaintext_terminates: 'in_enclave' },
    })
    const s = teeAttestation(bindingWith(filed(v)))
    expect(s?.verdict).toEqual(v)
    expect(s?.at).toBe(1_700_000_000_000)
    expect(s?.mode).toBe('dstack-tdx')
  })

  it.each([
    ['vendor_chain_invalid'],
    ['measurement_mismatch'],
    ['key_binding_mismatch'],
    ['aux_binding_absent'],
  ])('reads a %s refusal as failed', (failureTag) => {
    const s = teeAttestation(bindingWith(filed(verdict({ pass: false, failureTag }))))
    expect(s?.status).toBe('failed')
    expect(s?.reason).toBeUndefined()
    expect(s?.verdict?.failureTag).toBe(failureTag)
  })

  // The hooks hand these to React, which re-renders whenever a snapshot's
  // identity changes; a fresh object per read would never settle.
  it('answers one object per status', () => {
    const tee = filed()
    expect(teeAttestation(bindingWith(tee))).toBe(teeAttestation(bindingWith(tee, 'age1other')))
  })
})

describe('what routing may read as attested', () => {
  it('is true for a verdict that checked both references', () => {
    const b = bindingWith(filed())
    expect(teeAttestation(b)?.status).toBe('attested')
    expect(isTeeAttested(b)).toBe(true)
  })

  // A pass on its own means real confidential silicon running SOME measured
  // software — what an attacker gets for the price of a CVM. Routing on it
  // would gate on hardware rather than on software, i.e. on nothing an
  // operator cannot buy.
  it.each([
    ['recognized no build', { composeRelease: false }],
    ['recognized no guest image', { osImage: false }],
  ])('is FALSE for a verdict that passed the hardware checks but %s', (_label, checks) => {
    const b = bindingWith(filed(verdict({ checks })))
    expect(teeAttestation(b)?.status).toBe('verified')
    expect(isTeeAttested(b)).toBe(false)
  })

  it('is false for a refused verdict', () => {
    const b = bindingWith(filed(verdict({ pass: false, failureTag: 'measurement_mismatch' })))
    expect(teeAttestation(b)?.status).toBe('failed')
    expect(isTeeAttested(b)).toBe(false)
  })

  it('is false for a node with no binding', () => {
    expect(isTeeAttested(undefined)).toBe(false)
    expect(teeAttestation(undefined)).toBeUndefined()
  })

  // Fail closed across a key rotation. The evidence attests ONE ephemeral
  // recipient; once the row drops it the verdict is about a key this client no
  // longer seals to, and reporting it would let `require_tee` route to a
  // sealing key nothing attested.
  it('stops being true the moment the row loses its recipient', () => {
    const tee = filed()
    expect(isTeeAttested(teeBindingFor(rowWith(tee)))).toBe(true)
    expect(isTeeAttested(teeBindingFor(rowWith(tee, null)))).toBe(false)
  })
})

// The split that fixes the reported bug: an attested node blinking out of the
// picker on every key rotation, because a display filter was asking the
// dispatch question. Both halves are asserted together in every case here —
// testing either alone is how they would drift back into one predicate.
describe('display grace vs routing gate', () => {
  it('agree while a node is attested', () => {
    const b = bindingWith(filed())
    record(filed())
    expect(isTeeAttested(b)).toBe(true)
    expect(isTeeAttestedOrRechecking(nodeRef(), b)).toBe(true)
  })

  // The rotation window: from the moment the key expires until the next probe
  // carries its successor the row has no recipient, so there is no binding,
  // and a binding-shaped predicate had nothing to be graceful about. Reported
  // twice from a live node as "it disappeared, then showed back up".
  it('holds the row through the window where there is no binding at all', () => {
    record(filed())
    expect(teeBindingFor(rowWith(filed(), null))).toBeUndefined()
    expect(isTeeAttestedOrRechecking(nodeRef(), undefined)).toBe(true)
    expect(isTeeAttested(undefined)).toBe(false)
  })

  // Bounded, because it is the one arm that outlives evidence. The bound is
  // generous because it is NOT what makes the grace safe — being overridden
  // is: the registry's next probe replaces it. The bound only stops an
  // abandoned record living forever.
  it('expires the grace, so a node that went dark stops being offered', () => {
    const t0 = Date.now()
    record(filed(), EPHEMERAL, t0)
    expect(isTeeAttestedOrRechecking(nodeRef(), undefined, t0 + 29 * 60_000)).toBe(true)
    expect(isTeeAttestedOrRechecking(nodeRef(), undefined, t0 + 31 * 60_000)).toBe(false)
    expect(isTeeAttestedOrRechecking(nodeRef(), undefined, t0 + DISPLAY_GRACE_MS - 1)).toBe(true)
    expect(isTeeAttestedOrRechecking(nodeRef(), undefined, t0 + DISPLAY_GRACE_MS)).toBe(false)
  })

  // The grace cannot promote a node that never attested — that would make the
  // filter meaningless for exactly the nodes it exists to exclude.
  it('never covers a node with no attested verdict behind it', () => {
    record(unreachable())
    expect(isTeeAttestedOrRechecking(nodeRef(), bindingWith(unreachable()))).toBe(false)
    expect(isTeeAttestedOrRechecking(nodeRef(), undefined)).toBe(false)
    expect(isTeeAttestedOrRechecking(undefined, bindingWith(filed()))).toBe(false)
  })

  // One entry per NODE: two nodes of one operator run separate CVMs.
  it('does not lend one node’s grace to its sibling', () => {
    record(filed())
    expect(isTeeAttestedOrRechecking({ ...nodeRef(), nodeId: 2n }, undefined)).toBe(false)
    expect(isTeeAttestedOrRechecking({ ...nodeRef(), operatorId: 7n }, undefined)).toBe(false)
  })

  it('folds in nothing for a row with no verdict', () => {
    recordTeeVerdicts([rowWith(undefined)])
    expect(isTeeAttestedOrRechecking(nodeRef(), undefined)).toBe(false)
  })

  // A JUDGEMENT ends it, at once and permanently — including after the binding
  // it was reached under is gone, which is why the store erases the node rather
  // than relying on a lookup that has no key to use.
  it.each([
    ['failed', verdict({ pass: false, failureTag: 'vendor_chain_invalid' })],
    ['verified', verdict({ checks: { composeRelease: false } })],
  ])('drops a previously-attested node on a %s re-check', (_label, second) => {
    record(filed())
    expect(isTeeAttestedOrRechecking(nodeRef(), bindingWith(filed()))).toBe(true)

    record(filed(second), 'age1rotated')
    const rotated = bindingWith(filed(second), 'age1rotated')
    expect(isTeeAttestedOrRechecking(nodeRef(), rotated)).toBe(false)
    expect(isTeeAttested(rotated)).toBe(false)
    // And it stays dropped once the key rotates again and the binding is gone —
    // the erasure, not the lookup, is what holds here.
    expect(isTeeAttestedOrRechecking(nodeRef(), undefined)).toBe(false)
  })

  // A fresh judgement in hand outranks the grace even before it is folded in.
  it('reads a refusal in the binding before the grace', () => {
    record(filed())
    const refused = bindingWith(filed(verdict({ pass: false, failureTag: 'vendor_chain_invalid' })))
    expect(isTeeAttestedOrRechecking(nodeRef(), refused)).toBe(false)
  })

  // The reload. A refresh starts with no snapshot, and the row stayed hidden
  // for the WHOLE first cycle — chain read, probe, bundle fetch, collateral,
  // quote verify. That is the gap a payer running with the preference on
  // actually notices.
  it('bridges a reload, so a refresh does not start by hiding an attested node', () => {
    record(filed())
    expect(localStorage.getItem(PERSIST_KEY_FOR_TESTS)).not.toBeNull()

    __reloadTeeAttestationForTests()
    expect(isTeeAttestedOrRechecking(nodeRef(), undefined)).toBe(true)
    // Still fails closed for ROUTING, which is what keeps the bridge honest:
    // it buys a visible row, never a destination.
    expect(isTeeAttested(undefined)).toBe(false)
  })

  it('does not bridge a reload for a node that was refused', () => {
    record(filed())
    record(filed(verdict({ pass: false, failureTag: 'measurement_mismatch' })), 'age1rotated')
    expect(localStorage.getItem(PERSIST_KEY_FOR_TESTS)).toBeNull()

    __reloadTeeAttestationForTests()
    expect(isTeeAttestedOrRechecking(nodeRef(), undefined)).toBe(false)
  })

  // A hand-edited or clock-skewed record must not buy a longer grace than a
  // real one. Both are dropped rather than clamped: a record we cannot date is
  // a record we cannot bound.
  it.each([
    ['a future timestamp', () => Date.now() + 60 * 60_000],
    ['an expired one', () => Date.now() - 31 * 60_000],
    ['a non-number', () => 'soon' as unknown as number],
  ])('ignores a persisted record with %s', (_label, at) => {
    localStorage.setItem(PERSIST_KEY_FOR_TESTS, JSON.stringify({ '42:1': at() }))
    __reloadTeeAttestationForTests()
    expect(isTeeAttestedOrRechecking(nodeRef(), undefined)).toBe(false)
  })

  it.each([
    ['an array', '[1]'],
    ['not JSON', '{'],
  ])('starts cold from a persisted record that is %s', (_label, raw) => {
    localStorage.setItem(PERSIST_KEY_FOR_TESTS, raw)
    __reloadTeeAttestationForTests()
    expect(isTeeAttestedOrRechecking(nodeRef(), undefined)).toBe(false)
  })

  // The cap keeps the newest records, the ones likeliest to bridge the next
  // load.
  it('persists at most 64 nodes, newest first', () => {
    const t0 = Date.now() - 1_000
    for (let n = 0; n < 70; n++) {
      recordTeeVerdicts([{ operator: { ...OPERATOR, nodeId: BigInt(n) }, tee: filed() }], t0 + n)
    }
    const kept = Object.keys(
      JSON.parse(localStorage.getItem(PERSIST_KEY_FOR_TESTS)!) as Record<string, number>,
    )
    expect(kept).toHaveLength(64)
    expect(kept).not.toContain('42:5')
    expect(kept).toContain('42:6')
    expect(kept).toContain('42:69')

    __reloadTeeAttestationForTests()
    const graced = (n: number) =>
      isTeeAttestedOrRechecking({ ...nodeRef(), nodeId: BigInt(n) }, undefined)
    expect(graced(5)).toBe(false)
    expect(graced(6)).toBe(true)
  })

  // `unchecked` is OUR gap, not the operator's — the evidence endpoint 503'd,
  // or Intel's collateral was down. Evicting on it would let a blip on our side
  // pull an honest operator out of the picker, which is the one thing that
  // status exists to prevent. Routing still refuses the node throughout.
  it.each([
    ['unreachable evidence', unreachable],
    ['unreachable collateral', noCollateral],
  ])(
    'keeps a previously-attested node we could not re-check (%s), but never routes to it',
    (_label, status) => {
      record(filed())
      record(status(), 'age1rotated')
      const rotated = bindingWith(status(), 'age1rotated')
      expect(teeAttestation(rotated)?.status).toBe('unchecked')
      expect(isTeeAttestedOrRechecking(nodeRef(), rotated)).toBe(true)
      expect(isTeeAttestedOrRechecking(nodeRef(), undefined)).toBe(true)
      expect(isTeeAttested(rotated)).toBe(false)
    },
  )
})

describe('outcomes that are about us, not about the operator', () => {
  // An outage at Intel's PCS would otherwise mark every confidential operator
  // on the fleet as failing attestation, simultaneously.
  it('reports unreachable collateral as unchecked, never as a refusal', () => {
    const s = teeAttestation(bindingWith(noCollateral()))
    expect(s?.status).toBe('unchecked')
    expect(s?.reason).toBe('collateral_unreachable')
  })

  // The SDK files every fetch failure — no response, an error status, a body
  // that is not a bundle — under one tag.
  it('reports evidence that never arrived as unchecked', () => {
    const s = teeAttestation(bindingWith(unreachable()))
    expect(s?.status).toBe('unchecked')
    expect(s?.reason).toBe('evidence_unreachable')
  })
})

// The link is the one place a verified measurement becomes something a reader
// CLICKS, so the question these pin is not "does it render" but "can an
// unverified value reach it". Every refusal below is a state in which the app
// id is either absent or not covered by Intel's signature.
describe('the trust-center link', () => {
  const APP_ID = 'ab522d752817db3b2daa533315b8b1b97f179e6a'

  it('is built from the app id the replay recovered', () => {
    expect(phalaTrustCenterUrl(verdict({ measurements: { appId: APP_ID } }))).toBe(
      `https://trust.phala.com/app/${APP_ID}`,
    )
  })

  // The load-bearing one. A failed verdict still carries whatever the node
  // sent, and offering a link off it would put a node's own claim about its
  // identity in front of a payer at the exact moment we decided not to trust
  // the node.
  it('is withheld from a verdict that did not verify', () => {
    expect(
      phalaTrustCenterUrl(
        verdict({
          pass: false,
          failureTag: 'measurement_mismatch',
          measurements: { appId: APP_ID },
        }),
      ),
    ).toBeUndefined()
  })

  it('is withheld when the replay recovered no app id', () => {
    expect(phalaTrustCenterUrl(verdict({ measurements: {} }))).toBeUndefined()
    expect(phalaTrustCenterUrl(verdict())).toBeUndefined()
  })

  // The app id is a dstack concept; another verifier's verdict has nothing the
  // trust center could be keyed by.
  it('is withheld for a non-dstack verifier', () => {
    expect(
      phalaTrustCenterUrl(verdict({ verifierId: 'builtin', measurements: { appId: APP_ID } })),
    ).toBeUndefined()
  })

  // The value is interpolated into a URL. These are shapes a correct dstack
  // deployment never produces, so reaching the href at all means something
  // upstream is already wrong — fail closed rather than emit the link.
  it.each([
    ['a path escape', '../../evil'],
    ['a scheme', 'https://evil.example'],
    ['uppercase hex', APP_ID.toUpperCase()],
    ['too short', APP_ID.slice(0, 39)],
    ['too long', APP_ID + 'a'],
    ['empty', ''],
  ])('refuses %s', (_label, appId) => {
    expect(phalaTrustCenterUrl(verdict({ measurements: { appId } }))).toBeUndefined()
  })

  it('answers undefined for no verdict at all', () => {
    expect(phalaTrustCenterUrl(undefined)).toBeUndefined()
  })
})

describe('the node-information link', () => {
  const APP_ID = 'ab522d752817db3b2daa533315b8b1b97f179e6a'
  const OTHER_APP_ID = 'f0e1d2c3b4a5968778695a4b3c2d1e0fa1b2c3d4'
  const GATEWAY = `https://${APP_ID}-9090.dstack-pha-prod5.phala.network`
  const attested = verdict({ measurements: { appId: APP_ID } })

  it('is built from the replayed app id on the gateway that serves the node', () => {
    expect(phalaNodeInfoUrl(attested, GATEWAY)).toBe(
      `https://${APP_ID}-8090.dstack-pha-prod5.phala.network/`,
    )
  })

  it('follows the node to another Phala cluster', () => {
    expect(
      phalaNodeInfoUrl(attested, `https://${APP_ID}-9090.dstack-pha-prod7.phala.network`),
    ).toBe(`https://${APP_ID}-8090.dstack-pha-prod7.phala.network/`)
  })

  // The whole reason the domain is checked at all. An operator's own app id is
  // genuinely theirs, so the app-id comparison below passes here — nothing but
  // the gateway check stops us handing a payer a click-through onto the
  // operator's own HTML under a label reading "Phala's node information page".
  it('is withheld when a real app id is registered on a domain that is not Phala', () => {
    expect(phalaNodeInfoUrl(attested, `https://${APP_ID}-9090.evil.example`)).toBeUndefined()
  })

  it('is not fooled by a domain that merely ends in the gateway name', () => {
    expect(phalaNodeInfoUrl(attested, `https://${APP_ID}-9090.evilphala.network`)).toBeUndefined()
    expect(
      phalaNodeInfoUrl(attested, `https://${APP_ID}-9090.phala.network.evil.example`),
    ).toBeUndefined()
  })

  // The port belongs to the node's own listener and says nothing about where
  // the information page is — that is always the `-8090` label on the gateway.
  // So the host is read WITHOUT it. Reading `.host` instead of `.hostname`
  // carries the port into the pattern match, which then refuses; safe, but it
  // silently drops the link for every node registered with an explicit port,
  // and nothing else in this block would notice.
  it('ignores an explicit port on the node’s own URL', () => {
    expect(
      phalaNodeInfoUrl(attested, `https://${APP_ID}-9090.dstack-pha-prod5.phala.network:8443`),
    ).toBe(`https://${APP_ID}-8090.dstack-pha-prod5.phala.network/`)
  })

  // The vendor's apex is not the gateway zone. Anything else under
  // phala.network — a dangling CNAME, a subdomain takeover — is not a cluster,
  // and a suffix check would have admitted it.
  it('is withheld for a phala.network host that is not a gateway cluster', () => {
    expect(
      phalaNodeInfoUrl(attested, `https://${APP_ID}-9090.evil.example.phala.network`),
    ).toBeUndefined()
    expect(phalaNodeInfoUrl(attested, `https://${APP_ID}-9090.phala.network`)).toBeUndefined()
  })

  // The property doing the security work is that the host is read from
  // `URL.hostname` — already normalized — and re-emitted verbatim. These two
  // pin it: a rewrite that regexes the raw string, or reads `.host`, passes
  // every other case in this block and fails these.
  it('is not fooled by a gateway name in the userinfo', () => {
    expect(
      phalaNodeInfoUrl(
        attested,
        `https://${APP_ID}-9090.dstack-pha-prod5.phala.network@evil.example/`,
      ),
    ).toBeUndefined()
  })

  it('emits the normalized lowercase host', () => {
    expect(
      phalaNodeInfoUrl(attested, `https://${APP_ID}-9090.DSTACK-PHA-PROD5.PHALA.NETWORK`),
    ).toBe(`https://${APP_ID}-8090.dstack-pha-prod5.phala.network/`)
  })

  // A pass without `teeMeasurementChecked` is real TDX hardware running an
  // image we do not recognize — the chip beside this link says so in as many
  // words. Its sibling link still renders there (it resolves to Phala's own
  // site); this one would resolve into the operator's CVM.
  it('is withheld when the hardware verified but the software is unrecognized', () => {
    const unrecognized = verdict({
      checks: { composeRelease: false },
      measurements: { appId: APP_ID },
    })
    expect(phalaNodeInfoUrl(unrecognized, GATEWAY)).toBeUndefined()
    // The asymmetry is deliberate, so pin both halves together.
    expect(phalaTrustCenterUrl(unrecognized)).toBe(`https://trust.phala.com/app/${APP_ID}`)
  })

  // The guest-image half of the conjunction, which the compose case above
  // leaves untested: a release compose on an unrecognized image is not ours.
  it('is withheld when the guest image is unrecognized', () => {
    expect(
      phalaNodeInfoUrl(
        verdict({ checks: { osImage: false }, measurements: { appId: APP_ID } }),
        GATEWAY,
      ),
    ).toBeUndefined()
  })

  // The other half: a Phala host naming a deployment this verdict did not
  // attest. The link would be to a real, healthy, genuinely-attested CVM — just
  // not the one about to receive the prompt.
  it('is withheld when the host names a different app than the replay recovered', () => {
    expect(
      phalaNodeInfoUrl(attested, `https://${OTHER_APP_ID}-9090.dstack-pha-prod5.phala.network`),
    ).toBeUndefined()
  })

  it('is withheld from a verdict that did not verify', () => {
    expect(
      phalaNodeInfoUrl(
        verdict({
          pass: false,
          failureTag: 'measurement_mismatch',
          measurements: { appId: APP_ID },
        }),
        GATEWAY,
      ),
    ).toBeUndefined()
  })

  it('is withheld for a non-dstack verifier', () => {
    expect(
      phalaNodeInfoUrl(
        verdict({ verifierId: 'builtin', measurements: { appId: APP_ID } }),
        GATEWAY,
      ),
    ).toBeUndefined()
  })

  it('is withheld when the replay recovered no app id', () => {
    expect(phalaNodeInfoUrl(verdict({ measurements: {} }), GATEWAY)).toBeUndefined()
  })

  // A node fronted by a custom name has no `<app-id>-<port>.` prefix to read,
  // so there is nothing to check and correctly no link.
  it.each([
    ['a custom CNAME', 'https://node.someoperator.com'],
    ['a bare gateway domain with no app prefix', 'https://dstack-pha-prod5.phala.network'],
    ['no port segment', `https://${APP_ID}.dstack-pha-prod5.phala.network`],
    ['plain http', `http://${APP_ID}-9090.dstack-pha-prod5.phala.network`],
    ['not a URL', 'not a url'],
    ['empty', ''],
  ])('is withheld for %s', (_label, baseUrl) => {
    expect(phalaNodeInfoUrl(attested, baseUrl)).toBeUndefined()
  })

  it('answers undefined with no verdict or no base url', () => {
    expect(phalaNodeInfoUrl(undefined, GATEWAY)).toBeUndefined()
    expect(phalaNodeInfoUrl(attested, undefined)).toBeUndefined()
  })
})

// The connectors attested-only gate (connectors/guardrails.ts, posture rev 3):
// stricter than `isTeeAttested`, because it also reads where the attested
// software sends the plaintext.
describe('the connector verdict', () => {
  const IN_ENCLAVE = { plaintext_terminates: 'in_enclave' }
  const NAMED_UPSTREAM = {
    plaintext_terminates: 'named_upstream',
    upstream_base_url: 'https://api.x.ai/v1',
    zero_retention: true,
  }

  /** The binding for a node whose row carries this verdict. */
  const checked = (v: Verdict) => bindingWith(filed(v))

  it('is sealed-local for an attested node that keeps plaintext on the node', () => {
    expect(teeConnectorVerdict(checked(verdict({ posture: IN_ENCLAVE })))).toBe('sealed-local')
  })

  // The MainNet Phala node on 2026-09-25: attested, grok via api.x.ai.
  it('is attested-passthrough for a named upstream with confirmed zero retention', () => {
    expect(teeConnectorVerdict(checked(verdict({ posture: NAMED_UPSTREAM })))).toBe(
      'attested-passthrough',
    )
  })

  // zero_retention is omitempty on the wire, so an unconfirmed upstream
  // arrives as absent; only `true` counts.
  it.each([
    ['absent', { ...NAMED_UPSTREAM, zero_retention: undefined }],
    ['false', { ...NAMED_UPSTREAM, zero_retention: false }],
  ])('refuses a named upstream whose zero retention is %s', (_label, posture) => {
    const b = checked(verdict({ posture }))
    expect(isTeeAttested(b)).toBe(true)
    expect(teeConnectorVerdict(b)).toBe('not-attested')
  })

  describe('a Tinfoil passthrough', () => {
    // A Tinfoil node's posture as the node writes it: no zero-retention claim,
    // since the node sets one only for xAI's dialect, and the bound appraisal bit.
    const TINFOIL = {
      plaintext_terminates: 'named_upstream',
      upstream_base_url: 'https://inference.tinfoil.sh/v1',
      upstream_attested: true,
    }
    const appraised = (over: Parameters<typeof verdict>[0] = {}) =>
      checked(verdict({ posture: TINFOIL, upstreamAppraised: true, ...over }))

    it('qualifies once the node appraised the router with no carve-out', () => {
      expect(teeConnectorVerdict(appraised())).toBe('attested-passthrough')
    })

    // A retention claim that doesn't match its own route must not stop the
    // router's route from being tried.
    it('qualifies with a zero-retention claim as well', () => {
      const posture = { ...TINFOIL, zero_retention: true }
      expect(teeConnectorVerdict(appraised({ posture }))).toBe('attested-passthrough')
    })

    // The posture bit is node-authored; only the verdict's appraisal says
    // step 7 took the attested branch.
    it('refuses the same posture without the appraisal', () => {
      const b = checked(verdict({ posture: TINFOIL }))
      expect(isTeeAttested(b)).toBe(true)
      expect(teeConnectorVerdict(b)).toBe('not-attested')
    })

    it('refuses an appraisal that waived a rule', () => {
      expect(teeConnectorVerdict(appraised({ upstreamCarveOuts: ['debug'] }))).toBe('not-attested')
    })

    it('refuses an appraisal the measurements did not back', () => {
      expect(teeConnectorVerdict(appraised({ checks: { composeRelease: false } }))).toBe(
        'not-attested',
      )
    })

    // Each host needs its own evidence: a retention claim doesn't admit the
    // router, and an appraisal doesn't admit xAI or any other upstream.
    it('refuses the router on a zero-retention claim alone', () => {
      const posture = { ...TINFOIL, upstream_attested: false, zero_retention: true }
      expect(teeConnectorVerdict(checked(verdict({ posture })))).toBe('not-attested')
    })

    it.each([
      ['xAI', 'https://api.x.ai/v1'],
      ['an ACI/1 gateway', 'https://api.redpill.ai/v1'],
      ['a lookalike subdomain', 'https://inference.tinfoil.sh.attacker.example/v1'],
      ['a sibling subdomain', 'https://router.tinfoil.sh/v1'],
      ['the parent domain', 'https://tinfoil.sh/v1'],
      ['plain http', 'http://inference.tinfoil.sh/v1'],
      ['userinfo on the real host', 'https://user@inference.tinfoil.sh/v1'],
    ])('refuses an appraised upstream that is %s', (_label, upstream_base_url) => {
      expect(
        teeConnectorVerdict(
          checked(verdict({ posture: { ...TINFOIL, upstream_base_url }, upstreamAppraised: true })),
        ),
      ).toBe('not-attested')
    })

    // The appraisal is of the router. No enclave stands behind an image API,
    // whichever host serves it.
    it.each(['https://api.x.ai/v1', 'https://inference.tinfoil.sh/v1'])(
      'refuses a node that sends image prompts to %s',
      (image_upstream_base_url) => {
        const posture = { ...TINFOIL, image_upstream_base_url }
        expect(teeConnectorVerdict(appraised({ posture }))).toBe('not-attested')
        // Nor does xAI's kind of evidence admit it beside the appraisal.
        expect(
          teeConnectorVerdict(appraised({ posture: { ...posture, zero_retention: true } })),
        ).toBe('not-attested')
      },
    )
  })

  describe('a Tinfoil gateway', () => {
    // Live node 1/4's posture on 2026-12-22.
    const GATEWAY = {
      plaintext_terminates: 'named_upstream',
      upstream_base_url: 'https://inference-gateway.tinfoil.sh/v1',
      upstream_attested: true,
    }
    const sealed = (over: Parameters<typeof verdict>[0] = {}) =>
      checked(
        verdict({
          posture: GATEWAY,
          upstreamAppraised: true,
          sealedToModelEnclaves: true,
          ...over,
        }),
      )

    it('qualifies when the node sealed to the model enclaves it checked', () => {
      expect(teeConnectorVerdict(sealed())).toBe('attested-passthrough')
    })

    // An appraisal alone doesn't say the prompt was sealed past the gateway,
    // and a retention claim is xAI's kind of evidence.
    it('refuses it on any other evidence', () => {
      const appraisedOnly = verdict({ posture: GATEWAY, upstreamAppraised: true })
      expect(teeConnectorVerdict(checked(appraisedOnly))).toBe('not-attested')
      const retentionOnly = verdict({ posture: { ...GATEWAY, zero_retention: true } })
      expect(teeConnectorVerdict(checked(retentionOnly))).toBe('not-attested')
    })

    it('refuses an appraisal that waived a rule, or that the measurements did not back', () => {
      expect(teeConnectorVerdict(sealed({ upstreamCarveOuts: ['debug'] }))).toBe('not-attested')
      expect(teeConnectorVerdict(sealed({ checks: { composeRelease: false } }))).toBe(
        'not-attested',
      )
    })

    it('refuses a node that sends image prompts elsewhere', () => {
      const posture = { ...GATEWAY, image_upstream_base_url: 'https://api.x.ai/v1' }
      expect(teeConnectorVerdict(sealed({ posture }))).toBe('not-attested')
    })

    it.each([
      ['a lookalike', 'https://inference-gateway.tinfoil.sh.attacker.example/v1'],
      ['xAI', 'https://api.x.ai/v1'],
      ['plain http', 'http://inference-gateway.tinfoil.sh/v1'],
    ])('refuses a sealing upstream that is %s', (_label, upstream_base_url) => {
      expect(teeConnectorVerdict(sealed({ posture: { ...GATEWAY, upstream_base_url } }))).toBe(
        'not-attested',
      )
    })
  })

  // The card names one host, and the image tool's prompt can carry connector
  // content, so images have to go to that host too.
  it('qualifies when images go to the same named upstream as text', () => {
    const posture = { ...NAMED_UPSTREAM, image_upstream_base_url: 'https://api.x.ai/v1/images' }
    expect(teeConnectorVerdict(checked(verdict({ posture })))).toBe('attested-passthrough')
  })

  it.each([
    ['another provider', 'https://images.example/v1'],
    ['a lookalike of the named one', 'https://api.x.ai.attacker.example/v1'],
    ['the named one over plain http', 'http://api.x.ai/v1'],
    ['an unparseable url', 'not a url'],
  ])('refuses a node that sends image prompts to %s', (_label, image_upstream_base_url) => {
    const posture = { ...NAMED_UPSTREAM, image_upstream_base_url }
    expect(teeConnectorVerdict(checked(verdict({ posture })))).toBe('not-attested')
  })

  it.each([
    ['missing', undefined],
    ['unparseable', 'not a url'],
    ['host-less', 'file:///v1'],
  ])('refuses a named upstream whose url is %s', (_label, upstream_base_url) => {
    expect(
      teeConnectorVerdict(checked(verdict({ posture: { ...NAMED_UPSTREAM, upstream_base_url } }))),
    ).toBe('not-attested')
  })

  it('refuses an attested node that makes no posture claim', () => {
    const b = checked(verdict())
    expect(isTeeAttested(b)).toBe(true)
    expect(teeConnectorVerdict(b)).toBe('not-attested')
  })

  // Built straight into the status, so this pins the verdict's own reading,
  // not the SDK posture check's refusal of the same block.
  it('refuses an unrecognised plaintext claim, even with zero retention and an upstream', () => {
    expect(
      teeConnectorVerdict(
        checked(
          verdict({
            posture: {
              plaintext_terminates: 'somewhere',
              upstream_base_url: 'https://api.x.ai/v1',
              zero_retention: true,
            },
          }),
        ),
      ),
    ).toBe('not-attested')
  })

  it.each([
    ['sealed-local', IN_ENCLAVE],
    ['passthrough', NAMED_UPSTREAM],
  ])('refuses a %s claim the measurements did not back', (_label, posture) => {
    expect(
      teeConnectorVerdict(checked(verdict({ posture, checks: { composeRelease: false } }))),
    ).toBe('not-attested')
  })

  it.each([
    ['sealed-local', IN_ENCLAVE],
    ['passthrough', NAMED_UPSTREAM],
  ])('refuses a failed verdict with a %s claim', (_label, posture) => {
    const b = checked(verdict({ posture, pass: false, failureTag: 'vendor_chain_invalid' }))
    expect(teeAttestation(b)?.status).toBe('failed')
    expect(teeConnectorVerdict(b)).toBe('not-attested')
  })

  it('is missing, not a judgement, with no verdict or when we could not check', () => {
    expect(teeConnectorVerdict(undefined)).toBe('missing')
    for (const status of [unreachable(), noCollateral()]) {
      const b = bindingWith(status)
      expect(teeAttestation(b)?.status).toBe('unchecked')
      expect(teeConnectorVerdict(b)).toBe('missing')
    }
  })

  it('qualifies exactly the two attested postures', () => {
    expect(connectorVerdictQualifies('sealed-local')).toBe(true)
    expect(connectorVerdictQualifies('attested-passthrough')).toBe(true)
    expect(connectorVerdictQualifies('not-attested')).toBe(false)
    expect(connectorVerdictQualifies('missing')).toBe(false)
  })

  describe('for the node a request is sealed to', () => {
    const target = { operatorId: 42n, nodeId: 1n, recipient: EPHEMERAL }
    const rowOf = (v: Verdict) => rowWith(filed(v))

    it('reads the verdict for that node and recipient', () => {
      expect(connectorVerdictForNode([rowOf(verdict({ posture: IN_ENCLAVE }))], target)).toBe(
        'sealed-local',
      )
    })

    it('refuses a node outside the catalog, or one probed against that key with no verdict', () => {
      const row = rowOf(verdict({ posture: IN_ENCLAVE }))
      expect(connectorVerdictForNode([row], { ...target, nodeId: 2n })).toBe('not-attested')
      expect(connectorVerdictForNode([rowWith(undefined)], target)).toBe('not-attested')
    })

    // Every row looks like this after a reload and until a cycle reaches the
    // node: no verdict and no key, which says nothing about its TEE.
    it('is missing for a row no cycle has reached yet', () => {
      expect(connectorVerdictForNode([rowWith(undefined, null)], target)).toBe('missing')
    })

    // Node ids are per operator, so the lookup must match both.
    it('does not read another operator’s node with the same node id', () => {
      const row = rowOf(verdict({ posture: IN_ENCLAVE }))
      const otherOperator = { ...row, operator: { ...row.operator, id: 7n } }
      expect(connectorVerdictForNode([otherOperator, row], target)).toBe('sealed-local')
      expect(connectorVerdictForNode([otherOperator], target)).toBe('not-attested')
    })

    // The dispatch self-heal can re-probe a fresh ephemeral mid-request. No
    // verdict describes it yet, so it must not inherit the row's.
    it('is missing for a recipient no verdict describes', () => {
      const rows = [rowOf(verdict({ posture: NAMED_UPSTREAM }))]
      expect(connectorVerdictForNode(rows, target)).toBe('attested-passthrough')
      expect(connectorVerdictForNode(rows, { ...target, recipient: 'age1reprobed' })).toBe(
        'missing',
      )
      // Including a row whose own recipient has expired.
      expect(
        connectorVerdictForNode(
          [rowWith(filed(verdict({ posture: NAMED_UPSTREAM })), null)],
          target,
        ),
      ).toBe('missing')
    })

    // A key rotation leaves the new key without a verdict until the registry's
    // next probe; a turn waits for that instead of refusing a node about to
    // qualify.
    describe('waiting for a pending verdict', () => {
      const NEW_KEY = 'age1fake42x1'
      const sealedTo = { operatorId: 42n, nodeId: 1n, recipient: NEW_KEY }

      /** The catalog the way discovery publishes it: one node, this verdict,
       *  under this recipient. */
      function publish(v: Verdict | TEEStatus, recipient: string = NEW_KEY): void {
        const tee = 'mode' in v ? v : filed(v)
        setCatalogSnapshot(fakeRows([fakeOperator({ id: 42, tee, ephemeralRecipient: recipient })]))
      }

      it('answers at once when there is a verdict', async () => {
        const rows = () => [rowOf(verdict({ posture: NAMED_UPSTREAM }))]
        await expect(waitForConnectorVerdict(rows, target, 60_000)).resolves.toBe(
          'attested-passthrough',
        )
      })

      it('answers at once for a node that isn’t attested', async () => {
        const rows = () => [rowOf(verdict({ posture: NAMED_UPSTREAM }))]
        await expect(
          waitForConnectorVerdict(rows, { ...target, nodeId: 2n }, 60_000),
        ).resolves.toBe('not-attested')
      })

      it('resolves with the verdict once a snapshot carries it', async () => {
        publish(verdict({ posture: NAMED_UPSTREAM }), 'age1old')
        const waiting = waitForConnectorVerdict(getCatalogSnapshot, sealedTo, 60_000)
        publish(verdict({ posture: NAMED_UPSTREAM }))
        await expect(waiting).resolves.toBe('attested-passthrough')
      })

      // A snapshot that still has no verdict for the key is not an answer.
      it('keeps waiting through a snapshot that still reads missing', async () => {
        publish(verdict({ posture: IN_ENCLAVE }), 'age1old')
        let settled = false
        const waiting = waitForConnectorVerdict(getCatalogSnapshot, sealedTo, 60_000).then((v) => {
          settled = true
          return v
        })
        publish(verdict({ posture: IN_ENCLAVE }), 'age1older')
        await new Promise((r) => setTimeout(r, 0))
        expect(settled).toBe(false)
        publish(verdict({ posture: IN_ENCLAVE }))
        await expect(waiting).resolves.toBe('sealed-local')
      })

      // A caller judging the key the catalog holds hands a getter, so a key
      // that lands during the wait is the one judged.
      it('re-reads a target getter on every snapshot', async () => {
        setCatalogSnapshot(
          fakeRows([
            fakeOperator({
              id: 42,
              tee: filed(verdict({ posture: IN_ENCLAVE })),
              ephemeralExpiry: 0,
            }),
          ]),
        )
        expect(getCatalogSnapshot()[0]?.ephemeralRecipient).toBeUndefined()
        const held = () => ({
          operatorId: 42n,
          nodeId: 1n,
          recipient: getCatalogSnapshot()[0]?.ephemeralRecipient ?? '',
        })
        const waiting = waitForConnectorVerdict(getCatalogSnapshot, held, 60_000)
        publish(verdict({ posture: IN_ENCLAVE }), 'age1landed')
        await expect(waiting).resolves.toBe('sealed-local')
      })

      it('gives up as missing when no verdict lands in time', async () => {
        publish(verdict({ posture: NAMED_UPSTREAM }), 'age1old')
        await expect(waitForConnectorVerdict(getCatalogSnapshot, sealedTo, 20)).resolves.toBe(
          'missing',
        )
      })

      // It lasts until the registry's next cycle, so waiting would only delay
      // the answer.
      it.each([
        ['unreachable evidence', unreachable],
        ['unreachable collateral', noCollateral],
      ])('doesn’t wait on a check that couldn’t run (%s)', async (_label, status) => {
        publish(status())
        expect(teeAttestation(teeBindingFor(getCatalogSnapshot()[0]!))?.status).toBe('unchecked')
        await expect(waitForConnectorVerdict(getCatalogSnapshot, sealedTo, 60_000)).resolves.toBe(
          'missing',
        )
      })

      // That unchecked verdict is about the old key; the new one may still
      // qualify on the next snapshot.
      it('waits on a key rotated past a check that couldn’t run', async () => {
        publish(unreachable(), 'age1old')
        let settled = false
        const waiting = waitForConnectorVerdict(getCatalogSnapshot, sealedTo, 60_000).then((v) => {
          settled = true
          return v
        })
        await new Promise((r) => setTimeout(r, 0))
        expect(settled).toBe(false)
        publish(verdict({ posture: IN_ENCLAVE }))
        await expect(waiting).resolves.toBe('sealed-local')
      })

      it('stops waiting when the turn is aborted', async () => {
        publish(verdict({ posture: NAMED_UPSTREAM }), 'age1old')
        const ctl = new AbortController()
        const waiting = waitForConnectorVerdict(getCatalogSnapshot, sealedTo, 60_000, ctl.signal)
        ctl.abort()
        await expect(waiting).resolves.toBe('missing')
        const already = new AbortController()
        already.abort()
        await expect(
          waitForConnectorVerdict(getCatalogSnapshot, sealedTo, 60_000, already.signal),
        ).resolves.toBe('missing')
      })

      // The wait holds a turn; its cap is the caller's, not a multiple of it.
      it('gives up at exactly the timeout', async () => {
        vi.useFakeTimers()
        try {
          publish(verdict({ posture: NAMED_UPSTREAM }), 'age1old')
          let result: string | undefined
          void waitForConnectorVerdict(getCatalogSnapshot, sealedTo, 1_000).then((v) => {
            result = v
          })
          await vi.advanceTimersByTimeAsync(999)
          expect(result).toBeUndefined()
          await vi.advanceTimersByTimeAsync(1)
          expect(result).toBe('missing')
        } finally {
          vi.useRealTimers()
        }
      })

      // Each wait subscribes to the catalog; one that ended must not keep
      // reading every snapshot for the life of the tab.
      it.each([
        ['a verdict lands', 60_000, false],
        ['the timeout', 5, false],
        ['an abort', 60_000, true],
      ] as const)(
        'stops reading snapshots once it ends on %s',
        async (_label, timeoutMs, abort) => {
          publish(verdict({ posture: IN_ENCLAVE }), 'age1old')
          const rows = vi.fn(getCatalogSnapshot)
          const ctl = new AbortController()
          const waiting = waitForConnectorVerdict(rows, sealedTo, timeoutMs, ctl.signal)
          if (abort) ctl.abort()
          else if (timeoutMs > 5) publish(verdict({ posture: IN_ENCLAVE }))
          await waiting
          const reads = rows.mock.calls.length
          publish(verdict({ posture: IN_ENCLAVE }), 'age1later')
          expect(rows).toHaveBeenCalledTimes(reads)
        },
      )
    })

    describe('the upstream host the review card names', () => {
      const hostFor = (posture: Record<string, unknown>, t = target) =>
        attestedUpstreamHost([rowOf(verdict({ posture }))], t)

      it('is the hostname of an attested passthrough node', () => {
        expect(hostFor(NAMED_UPSTREAM)).toBe('api.x.ai')
      })

      // The card names a host, not an endpoint.
      it('leaves out an explicit port', () => {
        expect(hostFor({ ...NAMED_UPSTREAM, upstream_base_url: 'https://api.x.ai:8443/v1' })).toBe(
          'api.x.ai',
        )
      })

      // DNS names are case-insensitive and URL lower-cases the hostname: the
      // same host, named as the card shows it.
      it('accepts an upper-case spelling of the host, named in lower case', () => {
        const posture = { ...NAMED_UPSTREAM, upstream_base_url: 'https://API.X.AI/v1' }
        expect(connectorVerdictForNode([rowOf(verdict({ posture }))], target)).toBe(
          'attested-passthrough',
        )
        expect(hostFor(posture)).toBe('api.x.ai')
      })

      // The node authors the url and proto's InferDialect calls anything
      // containing `api.x.ai` xAI, so only ATTESTED_PASSTHROUGH_HOST over
      // https qualifies.
      it.each([
        ['a lookalike subdomain', 'https://api.x.ai.attacker.example/v1'],
        ['the host only in the path', 'https://attacker.example/api.x.ai/v1'],
        ['the host only in the query', 'https://attacker.example/v1?u=api.x.ai'],
        ['plain http', 'http://api.x.ai/v1'],
        ['the parent domain', 'https://x.ai/v1'],
        ['a sibling subdomain', 'https://console.x.ai/v1'],
        ['a deeper subdomain', 'https://edge.api.x.ai/v1'],
        ['a host that only ends in it', 'https://fooapi.x.ai/v1'],
        ['a userinfo prefix', 'https://api.x.ai@attacker.example/'],
        ['userinfo on the real host', 'https://user:pw@api.x.ai/v1'],
        ['a username on the real host', 'https://user@api.x.ai/v1'],
        ['a password on the real host', 'https://:pw@api.x.ai/v1'],
        ['a trailing dot', 'https://api.x.ai./v1'],
      ])('refuses %s (%s)', (_label, upstream_base_url) => {
        const posture = { ...NAMED_UPSTREAM, upstream_base_url }
        expect(connectorVerdictForNode([rowOf(verdict({ posture }))], target)).toBe('not-attested')
        expect(hostFor(posture)).toBeNull()
      })

      it('is null on a sealed-local node', () => {
        expect(hostFor(IN_ENCLAVE)).toBeNull()
      })

      // The node authored the url; without a qualifying verdict it names nothing.
      it('is null when the same posture was not attested', () => {
        expect(
          attestedUpstreamHost(
            [rowOf(verdict({ posture: NAMED_UPSTREAM, checks: { composeRelease: false } }))],
            target,
          ),
        ).toBeNull()
      })

      it('is null without confirmed zero retention', () => {
        expect(hostFor({ ...NAMED_UPSTREAM, zero_retention: undefined })).toBeNull()
      })

      it('is the router on an appraised Tinfoil node, and null without the appraisal', () => {
        const posture = {
          plaintext_terminates: 'named_upstream',
          upstream_base_url: 'https://inference.tinfoil.sh/v1',
          upstream_attested: true,
        }
        expect(
          attestedUpstreamHost([rowOf(verdict({ posture, upstreamAppraised: true }))], target),
        ).toBe('inference.tinfoil.sh')
        expect(hostFor(posture)).toBeNull()
      })

      it('names what each host was admitted on', () => {
        expect(passthroughBasis('inference.tinfoil.sh')).toBe('appraised')
        expect(passthroughBasis('inference-gateway.tinfoil.sh')).toBe('model-enclave')
        expect(passthroughBasis('api.x.ai')).toBe('zero-retention')
        expect(passthroughBasis('api.redpill.ai')).toBeNull()
      })

      it('is null without a verdict, and for a re-probed recipient', () => {
        expect(attestedUpstreamHost([rowWith(undefined)], target)).toBeNull()
        expect(attestedUpstreamHost([rowWith(unreachable())], target)).toBeNull()
        expect(hostFor(NAMED_UPSTREAM, { ...target, recipient: 'age1reprobed' })).toBeNull()
        expect(hostFor(NAMED_UPSTREAM, { ...target, nodeId: 2n })).toBeNull()
      })
    })
  })
})
