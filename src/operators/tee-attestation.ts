/*
 * Copyright (c) 2026. TxnLab Inc.
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * What this tab knows about each node's TEE evidence, read off the catalog
 * rows. The checking is the SDK registry's: each probe that reaches a node
 * fetches its bundle and verifies it against the ephemeral key that same probe
 * verified (with `tee-verify.ts`'s verifier), so `CatalogRow.tee` is a verdict
 * about the row's own recipient, and a probe that does not reach the node
 * leaves the row with neither.
 *
 * This module turns that verdict into the states the app shows, keeps the
 * display grace that holds an attested node's row through the gaps (a
 * rotation, a reload), and answers the connector question. Fail closed: no
 * verdict for the row's current recipient is not attested.
 *
 * `attested` here is the SDK's routing rule (`isTeeAttested`): a pass that
 * rested on both the guest-image and the compose-release check, the only
 * conjunction a caller may read as "software we trust".
 */

import { useCallback, useSyncExternalStore } from 'react'

import { isTeeAttested as statusAttested, type TEEStatus } from '@txnlab/zerosignal'
import type { Verdict } from '@txnlab/zerosignal/tee'
import type { TEEPosture } from '@txnlab/zs-proto/attest'

import { subscribeCatalogSnapshot } from './catalog-snapshot.ts'

/** dstack's own information service, alongside the node's 9090. OBSERVED
 *  against a live deployment: it is not configured by us and the number appears
 *  nowhere else in this repo — our compose publishes only 9090 — so it is
 *  written down rather than derived, and a reader is not sent looking for the
 *  config that sets it. If dstack moves it the link 404s, which is why the copy
 *  beside it offers a lookup instead of asserting the page is there. */
const PHALA_INFO_PORT = 8090

/** The gateway zone, matched as a PATTERN rather than a suffix. A bare
 *  `.phala.network` suffix would also admit anything else under the vendor's
 *  apex — `evil.example.phala.network`, or a dangling CNAME there — and this
 *  value is interpolated into a link a payer clicks. Every cluster observed or
 *  documented takes the `dstack-<node>` form (`dstack-pha-prod5`,
 *  `dstack-pha-prod7`; see the node repo's `dstackprobe.sh`), so the pattern
 *  covers future clusters without covering the rest of the estate. A gateway
 *  that ever breaks the form loses its link, which is the safe direction. */
const PHALA_GATEWAY_HOST = /^dstack-[a-z0-9-]+\.phala\.network$/

/** How long a node that HAS attested keeps its picker row while it has no
 *  usable verdict — see `isTeeAttestedOrRechecking`. Covers a key rotation and
 *  a reload, in both of which an attested node briefly has no verdict for its
 *  current recipient.
 *
 *  Half an hour rather than minutes because **the bound is not what makes this
 *  safe** — being overridden is. The registry re-checks the node on its next
 *  probe, a real verdict replaces the optimistic row then, and a `failed` one
 *  erases the record. The bound only stops an abandoned record living forever.
 *  Routing never reads it. */
export const DISPLAY_GRACE_MS = 30 * 60_000

/** Where the grace survives a reload. NOT a verdict cache: it records only THAT
 *  a node passed and when. Display-only, bounded, erased by a refusal, and
 *  overwritten by the registry's own verdict on its next probe. No evidence, no
 *  key material — node ids and a timestamp. */
const PERSIST_KEY = 'hayai:teeAttested'

/** The same key, for the tests that seed a hand-edited record. Exported rather
 *  than duplicated so a rename cannot leave a test asserting against a key
 *  nothing writes. */
export const PERSIST_KEY_FOR_TESTS = PERSIST_KEY

/** Bounds what the persisted record can cost. A payer's fleet is small; this
 *  only stops an unbounded blob accumulating across months of browsing. */
const PERSIST_MAX_NODES = 64

/**
 * One node's verdict together with the recipient it was reached under.
 *
 * It exists only while the row has both: a node whose recipient is absent has
 * no binding rather than one the routing gate would have to refuse, because the
 * state that really describes is "not re-probed yet", and the display predicate
 * covers it through `TeeNodeRef`.
 */
export interface TeeBinding {
  operatorId: bigint
  nodeId: bigint
  /** The node's on-chain baseUrl, for the dev pages and the logs. */
  baseUrl: string
  mode: string
  /** The verified ephemeral the verdict's key-binding step checked. */
  ephemeralRecipient: string
  status: TEEStatus
}

/**
 * Project one catalog row onto a `TeeBinding`, or undefined when the node has
 * no verdict or no recipient.
 *
 * Takes a STRUCTURAL row rather than importing `CatalogRow`: catalog.ts already
 * imports selection-adapter.ts, and a value import here would close that loop.
 */
export function teeBindingFor(row: {
  operator: { id: bigint; nodeId: bigint; baseUrl: string }
  tee?: TEEStatus
  ephemeralRecipient?: string
}): TeeBinding | undefined {
  if (!row.tee || !row.ephemeralRecipient) return undefined
  return {
    operatorId: row.operator.id,
    nodeId: row.operator.nodeId,
    baseUrl: row.operator.baseUrl,
    mode: row.tee.mode,
    ephemeralRecipient: row.ephemeralRecipient,
    status: row.tee,
  }
}

/**
 * Which node a display question is about — the half of a `TeeBinding` that
 * survives the recipient going missing.
 *
 * "Should the picker still offer this node" is not a question about a key, but
 * asking it through a binding meant every gap in the key answered no. `mode` is
 * carried because a badge with no binding still needs to say WHICH verifier
 * would have to answer, and `status` so a refusal stays on screen through the
 * gap.
 */
export interface TeeNodeRef {
  operatorId: bigint
  nodeId: bigint
  mode: string
  status?: TEEStatus
}

/**
 * Project a row onto the node a display question is about, or undefined for a
 * node with neither a verdict nor a live display grace.
 *
 * The grace counts on its own because the row's verdict is the latest cycle's
 * and nothing carries it forward: a reload boots from a saved catalog that keeps
 * none, and a cycle that did not reach the node leaves it with none. An attested
 * node would otherwise drop out of the picker until its next probe; the grace
 * is what bridges that, and it can only hold a node that has attested.
 */
export function teeNodeRefFor(
  row: {
    operator: { id: bigint; nodeId: bigint }
    tee?: TEEStatus
  },
  now: number = Date.now(),
): TeeNodeRef | undefined {
  if (!row.tee) {
    const key = nodeKey(row.operator.id, row.operator.nodeId)
    const at = everAttested.get(key)
    if (at === undefined || now - at >= DISPLAY_GRACE_MS) return undefined
    return {
      operatorId: row.operator.id,
      nodeId: row.operator.nodeId,
      mode: lastMode.get(key) ?? '',
    }
  }
  return {
    operatorId: row.operator.id,
    nodeId: row.operator.nodeId,
    mode: row.tee.mode,
    status: row.tee,
  }
}

/**
 * What this tab knows about one node's evidence.
 *
 * `pending` (no verdict to show), `unchecked` (could not check — OUR problem,
 * never rendered as a failure) and `failed` (a verdict, and it is about the
 * operator) are kept apart because collapsing them puts an accusation in front
 * of the middle one.
 */
export type TeeAttestationStatus = 'pending' | 'unchecked' | 'verified' | 'attested' | 'failed'

export interface TeeAttestationState {
  status: TeeAttestationStatus
  /** The advertised mode this state is about, so a badge can say
   *  "nvidia-cc-snp, no verifier yet" rather than a bare failure. */
  mode: string
  /** The verdict, on every state but `pending`. */
  verdict?: Verdict
  /** Why we could not check, on `unchecked`. A stable tag, not prose. */
  reason?: TeeUncheckedReason
  /** Unix ms the verified evidence was generated; 0 on `pending`. */
  at: number
}

/**
 * Why a check produced no verdict. Deliberately NOT folded into the verdict's
 * failure tags: every one of those is a statement about the evidence, and
 * these are statements about us.
 */
export type TeeUncheckedReason =
  /** No response, an error status, or a body that is not a bundle. */
  'evidence_unreachable' | 'collateral_unreachable'

/** Failure tags that mean OUR check could not run, not that the node failed
 *  one — reporting these as refusals would turn one outage on our side into an
 *  accusation against every confidential operator at once. A failed load of
 *  the verifier itself reads as `collateral_unreachable` (discovery.ts). */
const NON_VERDICT_TAGS: Partial<Record<string, TeeUncheckedReason>> = {
  collateral_unreachable: 'collateral_unreachable',
  fetch_failed: 'evidence_unreachable',
}

// One state per status object, and one frozen `pending` per mode: the hooks
// below feed these to `useSyncExternalStore`, which re-renders whenever the
// snapshot's identity changes and would spin forever on a fresh object.
const states = new WeakMap<TEEStatus, TeeAttestationState>()
const pendingStates = new Map<string, TeeAttestationState>()

function pendingState(mode: string): TeeAttestationState {
  let s = pendingStates.get(mode)
  if (!s) {
    s = Object.freeze({ status: 'pending' as const, mode, at: 0 })
    pendingStates.set(mode, s)
  }
  return s
}

/** The registry's status as the SDK verifier returned it. */
function verdictOf(s: TEEStatus): Verdict {
  return {
    pass: s.verified,
    failureTag: s.failureTag,
    verifierId: s.verifierId,
    attestedAt: s.attestedAt,
    ...(s.attestedModelIds !== undefined && { attestedModelIds: s.attestedModelIds }),
    ...(s.detail !== undefined && { detail: s.detail }),
  }
}

function stateOf(s: TEEStatus): TeeAttestationState {
  let state = states.get(s)
  if (state) return state
  const reason = NON_VERDICT_TAGS[s.failureTag]
  state = Object.freeze({
    // Three-way on a pass, not boolean: a pass without both reference checks is
    // real hardware running software nobody vouches for, and must be visible as
    // its own thing — routing refuses it, the badge says why.
    status: reason
      ? 'unchecked'
      : !s.verified
        ? 'failed'
        : statusAttested({ tee: s })
          ? 'attested'
          : 'verified',
    mode: s.mode,
    verdict: verdictOf(s),
    ...(reason && { reason }),
    at: s.attestedAt,
  } satisfies TeeAttestationState)
  states.set(s, state)
  return state
}

/** One entry per NODE, never per operator — two nodes of one operator run
 *  separate CVMs. Interpolated as bigints: a `Number()` narrowing that rounded
 *  two ids together would hand one node's attestation to another. */
function nodeKey(operatorId: bigint, nodeId: bigint): string {
  return `${operatorId}:${nodeId}`
}

/**
 * This tab's state for one node, or undefined when the caller passed no
 * binding (the node advertises no TEE, or no probe has reached it).
 */
export function teeAttestation(binding: TeeBinding | undefined): TeeAttestationState | undefined {
  return binding ? stateOf(binding.status) : undefined
}

/**
 * Whether a verdict passed AND rested on both reference checks: the guest image
 * is a production dstack image, and the compose matched a published zs-node
 * release. The SDK's `isTeeAttested`, read off a verdict rather than a status.
 */
export function teeMeasurementChecked(verdict: Verdict | undefined): boolean {
  const checks = verdict?.detail?.measurementChecks
  return verdict?.pass === true && checks?.osImage === true && checks.composeRelease === true
}

/**
 * Phala's trust center page for a dstack deployment — a second opinion on the
 * same CVM from a party that is not us, which is the whole of its value.
 *
 * **The id comes from the REPLAY and from nowhere else.** `detail.measurements`
 * is populated only after `verifyEventLog` reproduced the quote's own RTMR3, so
 * an app id that reaches here is covered by Intel's signature. An id a node
 * simply handed over would be a self-report, and the convincing version of that
 * attack is a node naming SOMEONE ELSE'S app — one that is genuinely attested,
 * genuinely healthy, and is not the machine about to receive the prompt. That
 * link would look perfect. So this takes a VERDICT, never a bundle or an
 * advertisement, and answers undefined for one that did not verify.
 *
 * Note what it does NOT claim — that the page exists. The trust center knows
 * Phala-hosted deployments, and a self-hosted dstack CVM has a perfectly good
 * app id it will not find. That is why the copy beside it reads "look it up"
 * rather than "view": a lookup the reader performs stays true either way, where
 * a record we vouched for would not.
 */
export function phalaTrustCenterUrl(verdict: Verdict | undefined): string | undefined {
  const appId = replayedAppId(verdict)
  return appId ? `https://trust.phala.com/app/${appId}` : undefined
}

/**
 * The app id a dstack verdict RECOVERED, or undefined.
 *
 * Both outbound links are built from this rather than each re-deriving it, so
 * the rule the godoc above spends four paragraphs on — replay-only, never a
 * self-report — has one home and cannot come loose on one link while holding on
 * the other.
 */
function replayedAppId(verdict: Verdict | undefined): string | undefined {
  // The literal rather than the SDK's VERIFIER_ID_DSTACK, whose value import
  // would pull the verifier out of its lazy chunk. A test pins the two equal.
  if (!verdict?.pass || verdict.verifierId !== 'dstack-tdx') return undefined
  const appId = verdict.detail?.measurements?.appId
  // Hex and nothing else — this is interpolated into a URL handed to a browser.
  if (!appId || !/^[0-9a-f]{40}$/.test(appId)) return undefined
  return appId
}

/**
 * Phala's own information page for the CVM — running containers and host TCB
 * info, served by the platform rather than by the node.
 *
 * The gateway addresses a CVM as `<app-id>-<port>.<gateway-domain>`, which is
 * why the node's own listener answers at `…-9090.…`. We can recover the app id
 * from the replay, but **the gateway domain appears in nothing we can verify**:
 * not the quote, not the event log, not the measured compose. dstack resolves
 * it at boot from environment and user-config inputs that are outside the
 * measurement, and the hyphenated host form is synthesized by the gateway
 * itself. So the only place to read it is the node's on-chain `baseUrl` — which
 * the operator authored — and that is what the two checks below are for.
 *
 * They are not belt-and-braces; each closes a different door.
 *
 *  - Requiring the host's app id to EQUAL the replayed one rejects a URL naming
 *    a deployment we did not attest.
 *  - Requiring a Phala gateway domain is what stops the attack the first check
 *    cannot see. An operator's own app id is genuinely theirs, so nothing stops
 *    them registering `<their-real-app-id>-9090.evil.example` and collecting a
 *    click-through from our UI onto their HTML, under a label that says this is
 *    Phala's page about their node.
 *
 * The cost is stated rather than hidden: a self-hosted dstack gateway has a
 * real app id and a real information page, and gets no link. We cannot vouch
 * for an arbitrary domain, and the page this offers is Phala's.
 */
export function phalaNodeInfoUrl(
  verdict: Verdict | undefined,
  baseUrl: string | undefined,
): string | undefined {
  const appId = replayedAppId(verdict)
  // STRICTER THAN ITS SIBLING, and the asymmetry is the point. The trust-center
  // link resolves to content PHALA serves, so a pass is enough there — and it
  // is most useful exactly when we do not recognize the software, since that is
  // when a reader most wants somebody else's account. This link resolves to a
  // host inside the OPERATOR'S CVM. What keeps that page dstack's rather than
  // the operator's is that the image is one we published, which is precisely
  // what `teeMeasurementChecked` asserts and a pass alone does not: `verified`
  // is the status whose own chip reads "Anyone can rent a confidential VM and
  // run their own image in it." Offering to look up "Phala's node information"
  // under that sentence would be the card contradicting itself.
  //
  // The two coincide under today's policy (the enforced release match
  // hard-fails an unrecognized compose), so this is not reachable now — but
  // that flag moves in both directions and it lives in the SDK. Do not fold
  // this back into `replayedAppId`.
  if (!appId || !teeMeasurementChecked(verdict) || !baseUrl) return undefined

  let host: string
  try {
    const parsed = new URL(baseUrl)
    if (parsed.protocol !== 'https:') return undefined
    // `hostname`, never `host` and never a regex over `baseUrl` itself. This is
    // already IDNA-ToASCII'd, lowercased and stripped of embedded tabs and
    // newlines, and it is re-emitted VERBATIM below — so there is no parse/emit
    // differential for a homograph, a userinfo decoy
    // (`…phala.network@evil.example`), or a delimiter trick to open up. That
    // property, not the pattern match, is what does the security work here.
    host = parsed.hostname
  } catch {
    return undefined
  }

  const match = /^([0-9a-f]{40})-\d+\.(.+)$/.exec(host)
  if (!match) return undefined
  const [, hostAppId, gatewayDomain] = match
  if (hostAppId !== appId) return undefined
  if (!PHALA_GATEWAY_HOST.test(gatewayDomain)) return undefined
  return `https://${appId}-${PHALA_INFO_PORT}.${gatewayDomain}/`
}

/**
 * When each node last showed an `attested` verdict. Keyed by node rather than
 * recipient — that is the point of it — and persisted, so a reload does not
 * start by hiding every attested node.
 *
 * Written on an `attested` verdict and ERASED by any verdict that judged the
 * node and did not attest it. That erasure carries the safety: with no binding
 * in hand there is nothing to look a verdict up by, so "we hold no refusal for
 * this node" has to be a property of this map.
 */
const everAttested = new Map<string, number>()
/** The status each node last showed, so a change is logged once. */
const lastStatus = new Map<string, TeeAttestationStatus>()
/** The mode each node last advertised, for a badge held only by the grace.
 *  In memory only: after a reload such a badge names no mode until a probe. */
const lastMode = new Map<string, string>()
const listeners = new Set<() => void>()

/** Bumped whenever the grace moves. Exists so a DERIVED value — one computed
 *  by a plain function rather than read through a hook — can be a `useMemo`
 *  dependency. */
let version = 0

function notify(): void {
  version++
  for (const l of [...listeners]) l()
}

function subscribe(onChange: () => void): () => void {
  listeners.add(onChange)
  return () => {
    listeners.delete(onChange)
  }
}

/** Read the persisted grace back. Every failure mode — no localStorage, a
 *  quota'd-out write, a hand-edited blob — degrades to an empty map, which
 *  costs a few seconds of hidden row and never a wrong verdict. */
function hydratePersisted(): void {
  try {
    if (typeof localStorage === 'undefined') return
    const raw = localStorage.getItem(PERSIST_KEY)
    if (!raw) return
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return
    const now = Date.now()
    for (const [key, at] of Object.entries(parsed as Record<string, unknown>)) {
      // A future timestamp is a clock change or a tampered blob; either way it
      // would make the grace outlive its bound, so it is dropped rather than
      // clamped.
      if (typeof at !== 'number' || !Number.isFinite(at) || at > now) continue
      if (now - at >= DISPLAY_GRACE_MS) continue
      everAttested.set(key, at)
    }
  } catch {
    // Unparseable or unreadable: start cold.
  }
}

function persist(): void {
  try {
    if (typeof localStorage === 'undefined') return
    if (everAttested.size === 0) {
      localStorage.removeItem(PERSIST_KEY)
      return
    }
    // Newest first, so the cap drops the records least likely to bridge
    // anything on the next load.
    const kept = [...everAttested.entries()].sort((a, b) => b[1] - a[1]).slice(0, PERSIST_MAX_NODES)
    localStorage.setItem(PERSIST_KEY, JSON.stringify(Object.fromEntries(kept)))
  } catch {
    // A full or blocked store costs the reload bridge, nothing else.
  }
}

hydratePersisted()

/**
 * Folds one published catalog's verdicts into the display grace. The catalog
 * calls it once per discovery snapshot.
 *
 * `unchecked` is pointedly NOT an erasure: it means we could not check, and
 * letting our own outage evict an honest operator is what it exists to
 * prevent. `failed` and `verified` are judgements, so they erase.
 */
export function recordTeeVerdicts(
  rows: ReadonlyArray<{
    operator: { id: bigint; nodeId: bigint; baseUrl: string }
    tee?: TEEStatus
  }>,
  now: number = Date.now(),
): void {
  let moved = false
  for (const row of rows) {
    if (!row.tee) continue
    const key = nodeKey(row.operator.id, row.operator.nodeId)
    const state = stateOf(row.tee)
    lastMode.set(key, row.tee.mode)
    if (state.status === 'attested') {
      everAttested.set(key, now)
      moved = true
    } else if (state.status === 'failed' || state.status === 'verified') {
      moved = everAttested.delete(key) || moved
    }
    const prev = lastStatus.get(key)
    if (prev !== state.status) {
      lastStatus.set(key, state.status)
      // Debug, not warn: the SDK warns on a refusal itself. ids + baseUrl + the
      // stable tag only, never key or quote bytes.
      console.debug(
        `[zs/tee] operator ${row.operator.id} node ${row.operator.nodeId} (${row.operator.baseUrl}) ${prev ?? 'unknown'} → ${state.status}` +
          (state.verdict?.failureTag ? ` (${state.verdict.failureTag})` : ''),
      )
    }
  }
  if (moved) {
    persist()
    // Deferred: the catalog folds a snapshot in while it renders, and a
    // subscriber's update must not land inside another component's render.
    queueMicrotask(notify)
  }
}

/**
 * Whether this node may carry `tee_attested` on a routing descriptor.
 *
 * False for every node without a verdict for its current recipient, including
 * one whose key rotated since its last probe — the fail-closed direction, and
 * the only safe one.
 */
export function isTeeAttested(binding: TeeBinding | undefined): boolean {
  return binding !== undefined && statusAttested({ tee: binding.status })
}

/**
 * Whether this browser's verdict for a node backs an appraised upstream (SPEC
 * § 3c): it is attested, verifier step 7 admitted the upstream on the attested
 * branch, and the node names no carve-out. No status is false, since a check
 * still pending counts as not passed. The one rule under both the
 * `upstream_attested` badge and the connector gate.
 */
export function statusUpstreamAppraised(status: TEEStatus | undefined): boolean {
  return (
    status !== undefined &&
    statusAttested({ tee: status }) &&
    status.upstreamAppraised === true &&
    (status.upstreamCarveOuts?.length ?? 0) === 0
  )
}

/**
 * `statusUpstreamAppraised` for the `upstream_attested` badge: the binding's
 * status, else the node's held one, so the tier keeps
 * `isTeeAttestedOrRechecking`'s grace no further than that status reaches.
 *
 * Display only. The connector gate reads the binding's status alone, since the
 * held one may belong to a key the content would not be sealed to.
 */
export function teeUpstreamAppraised(ref: TeeNodeRef | undefined, binding?: TeeBinding): boolean {
  return statusUpstreamAppraised(binding?.status ?? ref?.status)
}

/**
 * Whether the node sends every prompt sealed to an enclave that runs the model
 * and that it checked itself. A node that also sends images to a hosted API
 * reads false for its chat models too: the verdict is per node, and SPEC § 3c
 * gives such a node the weaker wording.
 *
 * Picks the `upstream_attested` badge's wording, from the same status as
 * `teeUpstreamAppraised`. The connector gate reads it too, and passes no `ref`,
 * so a held status never clears a key it isn't about.
 */
export function teeSealedToModelEnclaves(
  ref: TeeNodeRef | undefined,
  binding?: TeeBinding,
): boolean {
  const status = binding?.status ?? ref?.status
  return statusUpstreamAppraised(status) && status?.sealedToModelEnclaves === true
}

/**
 * Whether connector content may go to a node: the operator can't read it there.
 * Stricter than
 * `isTeeAttested`, because it also reads where the attested software sends the
 * plaintext:
 *
 * - `sealed-local`: it stays on the node.
 * - `attested-passthrough`: it goes to one named upstream in PASSTHROUGH_ROUTES,
 *   over https, on the evidence that route names, image prompts included.
 * - `not-attested`: a judgement, including an attested node that makes no
 *   posture claim, forwards to an upstream without the evidence its route
 *   needs, or sends image prompts to a second party.
 * - `missing`: OUR gap (no verdict for this recipient yet).
 *
 * Callers that gate on this must treat both of the last two as "no"; see
 * `connectorVerdictQualifies`.
 */
export type ConnectorVerdict = 'sealed-local' | 'attested-passthrough' | 'not-attested' | 'missing'

export function connectorVerdictQualifies(v: ConnectorVerdict): boolean {
  return v === 'sealed-local' || v === 'attested-passthrough'
}

interface ConnectorAttestation {
  verdict: ConnectorVerdict
  /** Only on `attested-passthrough`: the upstream's hostname, from the verified posture. */
  upstreamHost: string | null
}

const NO_HOST = (verdict: ConnectorVerdict): ConnectorAttestation => ({
  verdict,
  upstreamHost: null,
})

/**
 * The upstream admitted on the provider's own confirmation of zero retention,
 * which the attested node checks on every reply: xAI.
 *
 * The posture's `upstream_base_url` is node-authored and not bound to the
 * quote, and the node's dialect detection (`InferDialect` in `proto/go/inject`) calls
 * any URL CONTAINING `api.x.ai` xAI, so `https://api.x.ai.attacker.example`
 * could boot as a zero-retention passthrough with operator-faked headers.
 * An exact host over https closes that on our side; binding the posture to
 * the measured config is the node/proto fix.
 */
export const ATTESTED_PASSTHROUGH_HOST = 'api.x.ai'

/**
 * The upstream admitted on the node's own appraisal rather than the provider's
 * word: Tinfoil's router. The node checked the router's enclave before sending
 * and pins the connection to it, which is more than xAI's per-reply header
 * says. Named exactly, like the xAI host, so the gate admits Tinfoil and not
 * every upstream a node appraises: an ACI/1 gateway fans out to providers the
 * payer cannot name.
 */
export const APPRAISED_PASSTHROUGH_HOST = 'inference.tinfoil.sh'

/**
 * Tinfoil's gateway, which relays prompts the node has sealed to the model's
 * own enclave and can't read them. Admitted only when the verdict shows that
 * sealing: an appraisal alone doesn't say the prompt was sealed past the
 * gateway.
 */
export const SEALED_PASSTHROUGH_HOST = 'inference-gateway.tinfoil.sh'

export type PassthroughBasis = 'zero-retention' | 'appraised' | 'model-enclave'

// One table, so a host can't be admitted without saying on what: the review
// card names the evidence from it, and has no default to fall back on.
const PASSTHROUGH_ROUTES: ReadonlyArray<{ host: string; basis: PassthroughBasis }> = [
  { host: ATTESTED_PASSTHROUGH_HOST, basis: 'zero-retention' },
  { host: APPRAISED_PASSTHROUGH_HOST, basis: 'appraised' },
  { host: SEALED_PASSTHROUGH_HOST, basis: 'model-enclave' },
]

/** What a qualifying passthrough host was admitted on; null for any other host. */
export function passthroughBasis(host: string): PassthroughBasis | null {
  return PASSTHROUGH_ROUTES.find((r) => r.host === host)?.basis ?? null
}

// WHATWG URL lower-cases the hostname, so `API.X.AI` is accepted as the same
// host (DNS is case-insensitive) and named in lower case; a trailing dot, a
// subdomain or a path that merely contains the host is not it. Userinfo is
// refused even on the real host: nothing legitimate puts credentials in this
// operator-authored URL, and the card would name a host the URL doesn't show.
function passthroughHost(url: string | undefined, host: string): string | null {
  if (!url) return null
  try {
    const u = new URL(url)
    const exact = u.protocol === 'https:' && u.hostname === host && !u.username && !u.password
    return exact ? u.hostname : null
  } catch {
    return null
  }
}

function readConnectorAttestation(binding: TeeBinding | undefined): ConnectorAttestation {
  const state = teeAttestation(binding)
  if (!state || state.status === 'pending' || state.status === 'unchecked') {
    return NO_HOST('missing')
  }
  if (state.status !== 'attested') return NO_HOST('not-attested')
  // The posture is node-authored. Since 9.10 the aux binding covers it, so on a
  // pass it is what the measured binary derived from its own config (refusing
  // to start a passthrough with neither confirmed zero retention nor an
  // appraised upstream), and the SDK's
  // posture check has already refused an incoherent block. An absent posture
  // makes no claim, so it isn't one.
  // The literals are proto's PLAINTEXT_IN_ENCLAVE and PLAINTEXT_NAMED_UPSTREAM,
  // spelled out because a value import would pull the verifier out of its lazy
  // chunk. A test pins them.
  const posture = teeVerdictPosture(state.verdict)
  if (posture?.plaintext_terminates === 'in_enclave') return NO_HOST('sealed-local')
  if (posture?.plaintext_terminates === 'named_upstream') {
    // The claim is "readable by one party the payer can identify", so each
    // route names its host exactly and needs its own evidence.
    const evidence: Record<PassthroughBasis, boolean> = {
      'zero-retention': posture.zero_retention === true,
      appraised: statusUpstreamAppraised(binding?.status),
      'model-enclave': teeSealedToModelEnclaves(undefined, binding),
    }
    // A turn's image tool writes its prompt from what the model has read,
    // connector content included, and the node sends that to its image API.
    const images = posture.image_upstream_base_url
    for (const route of PASSTHROUGH_ROUTES) {
      if (!evidence[route.basis]) continue
      // The card names one host, so images must go there too. A check of an
      // enclave covers the text route only: none stands behind an image API.
      if (images && (route.basis !== 'zero-retention' || !passthroughHost(images, route.host))) {
        continue
      }
      const upstreamHost = passthroughHost(posture.upstream_base_url, route.host)
      if (upstreamHost) return { verdict: 'attested-passthrough', upstreamHost }
    }
  }
  return NO_HOST('not-attested')
}

/**
 * The posture a passing verdict verified, typed. Undefined on a refusal: the
 * SDK sets it only after the aux binding hashed it, and hashing refuses any
 * field of the wrong type, which is what makes the cast safe.
 */
export function teeVerdictPosture(verdict: Verdict | undefined): TEEPosture | undefined {
  if (!verdict?.pass) return undefined
  return verdict.detail?.posture as TEEPosture | undefined
}

export function teeConnectorVerdict(binding: TeeBinding | undefined): ConnectorVerdict {
  return readConnectorAttestation(binding).verdict
}

type VerdictRows = ReadonlyArray<{
  operator: { id: bigint; nodeId: bigint; baseUrl: string }
  tee?: TEEStatus
  ephemeralRecipient?: string
}>

interface VerdictTarget {
  operatorId: bigint
  nodeId: bigint
  recipient: string
}

function connectorAttestationForNode(
  rows: VerdictRows,
  target: VerdictTarget,
): ConnectorAttestation {
  const row = rows.find(
    (r) => r.operator.id === target.operatorId && r.operator.nodeId === target.nodeId,
  )
  if (!row) return NO_HOST('not-attested')
  // The row's verdict is about the row's recipient. A request sealed to any
  // other key has no verdict yet, which is our gap, not a judgement of the
  // node: one the dispatch self-heal re-probed since, or a row with no
  // recipient at all, as every row has until a cycle reaches it (a reload, a
  // cycle without a relay). Asked first, so only a row this cycle probed
  // against that key can say the node advertises no TEE.
  if (row.ephemeralRecipient !== target.recipient) return NO_HOST('missing')
  if (!row.tee) return NO_HOST('not-attested')
  return readConnectorAttestation(teeBindingFor(row))
}

/**
 * The connector verdict for the node a request is about to be sealed to. A node
 * outside the catalog, or one that advertises no TEE, is `not-attested`.
 *
 * Judged against the recipient ACTUALLY being sealed to rather than the row's:
 * the dispatch self-heal can swap in a freshly re-probed ephemeral that no
 * verdict describes yet, and that must read as `missing`, not inherit the row's
 * verdict. Rows are structural for the same import-cycle reason as
 * `teeBindingFor`.
 */
export function connectorVerdictForNode(
  rows: VerdictRows,
  target: VerdictTarget,
): ConnectorVerdict {
  return connectorAttestationForNode(rows, target).verdict
}

/**
 * The connector verdict for a node, waiting up to `timeoutMs` while it is
 * `missing` because the catalog has not yet caught up with the key being
 * sealed to. A key rotation leaves the new key without a verdict until the
 * registry's probe re-checks it, and refusing in that window turns away a node
 * that is about to qualify. Read-only: it starts no check of its own. A check
 * that couldn't run (`unchecked`) lasts until the next cycle, so it isn't
 * waited for.
 *
 * `target` may be a getter, re-read on every check: a caller judging the key
 * the catalog holds then sees a key that lands during the wait.
 */
export function waitForConnectorVerdict(
  rows: () => VerdictRows,
  target: VerdictTarget | (() => VerdictTarget),
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<ConnectorVerdict> {
  const targetNow = typeof target === 'function' ? target : () => target
  const read = () => connectorVerdictForNode(rows(), targetNow())
  const initial = read()
  if (initial !== 'missing' || signal?.aborted) return Promise.resolve(initial)
  const t = targetNow()
  const row = rows().find((r) => r.operator.id === t.operatorId && r.operator.nodeId === t.nodeId)
  if (
    row?.ephemeralRecipient === t.recipient &&
    teeAttestation(row && teeBindingFor(row))?.status === 'unchecked'
  ) {
    return Promise.resolve(initial)
  }
  return new Promise((resolve) => {
    const finish = () => {
      clearTimeout(timer)
      unsubscribe()
      signal?.removeEventListener('abort', finish)
      resolve(read())
    }
    const unsubscribe = subscribeCatalogSnapshot(() => {
      if (read() !== 'missing') finish()
    })
    const timer = setTimeout(finish, timeoutMs)
    signal?.addEventListener('abort', finish, { once: true })
  })
}

/**
 * The hostname connector content is forwarded to, for the review card, only
 * when that node and recipient read `attested-passthrough`. Null otherwise: the
 * card never shows a host the gate didn't also rely on (see
 * `readConnectorAttestation` for how far that posture is trusted).
 */
export function attestedUpstreamHost(rows: VerdictRows, target: VerdictTarget): string | null {
  return connectorAttestationForNode(rows, target).upstreamHost
}

/**
 * Whether an "attested nodes only" DISPLAY filter should still offer this node.
 * Never a routing input — `isTeeAttested` above is, and this is deliberately
 * the laxer of the two.
 *
 * True when the node is attested right now, and ALSO, for a bounded window,
 * while a node that HAS attested has no verdict we can act on — a rotation, a
 * reload, or the ephemeral being momentarily absent. It takes a node rather
 * than a binding because in that last case there is no binding to take.
 *
 * Three properties keep the grace from becoming a hole: it is bounded by
 * `DISPLAY_GRACE_MS`; it ends immediately on a JUDGEMENT (`failed` and
 * `verified`-without-measurements both erase the map entry, while `unchecked`
 * is OUR gap and does not convict an operator); and it cannot promote a node
 * that never attested.
 *
 * `binding` is optional because its absence is the common case; pass it when it
 * exists so a fresh verdict is read before the grace is.
 */
export function isTeeAttestedOrRechecking(
  ref: TeeNodeRef | undefined,
  binding?: TeeBinding,
  now: number = Date.now(),
): boolean {
  if (!ref) return false
  if (binding) {
    const state = teeAttestation(binding)
    if (state?.status === 'attested') return true
    if (state && state.status !== 'pending' && state.status !== 'unchecked') return false
  }
  const at = everAttested.get(nodeKey(ref.operatorId, ref.nodeId))
  return at !== undefined && now - at < DISPLAY_GRACE_MS
}

/**
 * One node's attestation state, for a badge.
 *
 * With no binding, a JUDGEMENT already held about the node outranks "checking":
 * a `failed` or `verified` verdict stays on screen, because a neutral spinner
 * would quietly retract a refusal on every rotation. An `attested` one does NOT
 * survive — that is the direction in which a stale verdict would be a lie.
 */
export function useTeeAttestation(
  ref: TeeNodeRef | undefined,
  binding?: TeeBinding,
): TeeAttestationState | undefined {
  if (binding) return stateOf(binding.status)
  if (!ref) return undefined
  const held = ref.status && stateOf(ref.status)
  return held && (held.status === 'failed' || held.status === 'verified')
    ? held
    : pendingState(ref.mode)
}

/**
 * Subscribe to the DISPLAY predicate — `isTeeAttestedOrRechecking`, with its
 * grace across a key rotation.
 *
 * A separate hook rather than a boolean derived from `useTeeAttestation`: the
 * grace depends on `everAttested`, which the state does not carry, so deriving
 * it at a call site would silently answer the STRICT question and reintroduce
 * the flicker.
 *
 * Not for routing. `catalogRowToSelectionOperator` reads `isTeeAttested`.
 */
export function useTeeAttestedForDisplay(
  ref: TeeNodeRef | undefined,
  binding?: TeeBinding,
): boolean {
  const getSnapshot = useCallback(
    // DELEGATES rather than re-deriving: an inlined copy of the same rule made
    // a mutation to `isTeeAttestedOrRechecking` leave every hook test green.
    () => isTeeAttestedOrRechecking(ref, binding),
    [ref, binding],
  )
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
}

/**
 * Subscribe to "the display grace moved", for a caller that derives from it
 * without reading it through a hook. `uniqueModelsFromCatalog` is that caller:
 * a child's re-render cannot recompute its parent's memo.
 */
export function useTeeAttestationVersion(): number {
  const get = useCallback(() => version, [])
  return useSyncExternalStore(subscribe, get, get)
}

/** Simulate a page reload: drop everything this tab held in memory, then read
 *  the persisted grace back exactly as module load does. Distinct from
 *  `__resetTeeAttestationForTests`, which also wipes the persisted record — the
 *  difference between the two IS the bridge under test. */
export function __reloadTeeAttestationForTests(): void {
  everAttested.clear()
  lastStatus.clear()
  lastMode.clear()
  pendingStates.clear()
  hydratePersisted()
  notify()
}

export function __resetTeeAttestationForTests(): void {
  everAttested.clear()
  lastStatus.clear()
  lastMode.clear()
  pendingStates.clear()
  try {
    if (typeof localStorage !== 'undefined') localStorage.removeItem(PERSIST_KEY)
  } catch {
    // Nothing to reset.
  }
  // `listeners` is deliberately NOT cleared. A subscriber is owned by a mounted
  // component's `useSyncExternalStore`, which unsubscribes on unmount; dropping
  // the set here would silently detach a live one from a store that keeps
  // changing, and the component would render a frozen verdict forever.
}
