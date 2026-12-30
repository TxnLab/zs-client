/*
 * Copyright (c) 2026. TxnLab Inc.
 * SPDX-License-Identifier: Apache-2.0
 */

// Runs the TEE verifier this app runs — the SDK's, with this build's references
// (`src/operators/tee-verify.ts`) — against a real node's evidence and prints
// what came back.
//
// Named after `zs-proxy tee inspect`, which fetches the same endpoint — so be
// precise about what is different, because "run both and compare" is the point.
// The proxy's command answers an OPERATOR's question ("what does this node's
// measured compose say, and what do I paste into the release allowlists"), and
// its quote-chain step is opt-in behind `--chain`. This one answers a PAYER's
// ("would my browser seal to this node"): it always runs the chain step, and it
// additionally checks the key binding against an independently-supplied
// (operator id, ephemeral recipient), the aux binding against an independently
// supplied node id, and the freshness window — none of which the operator-side
// tool has any input for.
//
// WHY IT EXISTS. `verifyTeeEvidence` is wired into the app — `catalog.ts`
// drives it on every catalog tick via `useTeeAttestationDriver`, and an
// `attested` verdict is what sets `tee_attested` on a routing descriptor — but
// that path runs against whatever nodes happen to be registered, reports one
// tag, and is invisible unless you are watching a specific operator. The other
// evidence is the SDK's verdict vectors, which drive captured quotes with the
// vendor-chain step stubbed. Neither lets you point the verifier at ONE node
// you are debugging and read every step's answer, which is all this does.
//
// WHY A SCRIPT RATHER THAN A TEST — three reasons, in order of weight:
//
//   - A test that needs a live node is a test that fails when the node is down.
//     The default suite is `vitest run` over `src/**/*.test.{ts,tsx}`
//     (vitest.config.ts), so anything under `scripts/` is outside the glob BY
//     CONSTRUCTION — "off by default" is a property of the layout, not of a
//     guard someone can delete. The node repo buys the same property with a
//     `kronklive` build tag; vitest has no equivalent, only an env-gated
//     `skipIf` that still collects and imports the file on every CI run.
//   - IT ASSERTS NOTHING, and must not. The interesting outcomes here are
//     REFUSALS — a node on an unpublished build, a moved comment in its
//     compose, a stale release list — and every one of them is a legitimate
//     verdict to report rather than a harness failure. Asserting a pass would
//     also make this red for the operator whose node is the thing under
//     investigation, which is exactly who runs it.
//   - The suite runs in jsdom under `src/test/setup-env.ts`, which scrubs env
//     vars and installs global shims. This needs Node's real fetch, against a
//     real node and a real PCCS.
//
// RUN IT:
//
//   ZS_TEE_NODE_URL=https://<app-id>-9090.<gateway-domain> pnpm run tee:inspect
//   pnpm run tee:inspect https://<app-id>-9090.<gateway-domain>   # same thing
//
// Optional, and the first three are the ones that decide what the verdict is
// WORTH — see the "context" block it prints:
//
//   ZS_TEE_OPERATOR_ID=42            the chain-resolved operator id
//   ZS_TEE_NODE_ID=1                 the chain-resolved node id
//   ZS_TEE_EPHEMERAL_PUBKEY=age1…    the signature-verified ephemeral recipient
//   ZS_TEE_ALLOW_STUB=1              accept a stub bundle (dev nodes only)
//   ZS_TEE_PCCS_URL=https://…        override Phala's CORS-enabled PCCS mirror
//
// EXIT CODES, and the split is the whole point of having them:
//
//   0  a verdict about this node's evidence was obtained and printed — PASS OR
//      FAIL. The tool reports; it does not gate.
//   2  no verdict was obtained: no usable URL, node unreachable, no
//      advertisement, no bundle, or our own PCCS dependency failed
//      (`collateral_unreachable` — an outage on our side, which says nothing
//      about this operator).
//   1  the harness itself crashed.
//
// WHAT A CLEAN RUN ESTABLISHES. On a real bundle `pass: true` alone means real
// Intel TDX silicon on a production dstack guest image running SOME measured
// software; `measurementChecked: true` is what adds "software we published".
// Under `ZS_TEE_ALLOW_STUB` a pass means far less again: a stub bundle carries
// no quote and no event log, so it is a statement about a dev fixture and about
// nothing that was measured. Read the report's own notes rather than the boolean.

import { fileURLToPath } from 'node:url'

import { joinAttestationUrl } from '@txnlab/zerosignal'
import { EVIDENCE_MAX_AGE_CEILING_MS, type Verdict } from '@txnlab/zerosignal/tee'
import { WeightsState } from '@txnlab/zs-proto/attest'
import {
  decodeEvidenceBundle,
  upstreamAttested,
  type TEEAdvertisement,
  type TEEEvidenceBundle,
} from '@txnlab/zs-proto/inject'
import { loadEnv } from 'vite'

import {
  composePolicyForBundle,
  devTeeOverrides,
  trustedOSImageDigests,
} from '../src/operators/tee-allowlist.ts'
import { buildTeeVerifier } from '../src/operators/tee-verify.ts'

/**
 * Loads `.env` / `.env.local` the way a dev build does, because otherwise this
 * script answers a DIFFERENT QUESTION THAN IT CLAIMS TO.
 *
 * `tee-allowlist.ts` reads the five `VITE_ZS_DEV_TEE_*` names from
 * `import.meta.env` under Vite and from `process.env` here — and tsx loads no
 * env file, so without this the script silently reports a STOCK build's verdict
 * while the browser it is meant to mirror reaches the opposite one. That failure
 * is quiet in the worst direction: it prints `unattested` with three compose
 * violations for a node the dev app accepts, and nothing on the report says the
 * override was absent rather than rejected.
 *
 * Vite's own `loadEnv` rather than a hand-rolled read, so file precedence
 * (`.env` then `.env.local`) is the same rule the build applies rather than a
 * second one to keep in step. A real shell variable still WINS — assigning only
 * the unset names keeps `VITE_ZS_DEV_TEE_UNPUBLISHED= pnpm tee:inspect …` a
 * working way to ask for the stock verdict.
 */
function loadDevEnvFiles(): void {
  const dir = fileURLToPath(new URL('..', import.meta.url))
  const fromFiles = loadEnv('development', dir, 'VITE_ZS_DEV_TEE_')
  for (const [k, v] of Object.entries(fromFiles)) {
    if (process.env[k] === undefined) process.env[k] = v
  }
}

loadDevEnvFiles()

const DETAILS_PATH = '/v1/zs/details'
/** Longer than the app's 2 s on purpose: a diagnostic should report a slow
 *  node's answer rather than time out on it. */
const FETCH_TIMEOUT_MS = 10_000

/** A verdict was obtained and printed. Whether it PASSED is not this tool's business. */
const EXIT_REPORTED = 0
/** No verdict was obtained. Never 0: a harness that exits clean on "I did not run" passes quietly. */
const EXIT_COULD_NOT_RUN = 2

/**
 * Prints why nothing was verified and marks the run as having produced no
 * verdict. Every call site `return`s it, so nothing is printed after one.
 *
 * A skip does NOT imply an empty report: the `collateral_unreachable` path
 * prints observations about the bundle first, deliberately, and then skips —
 * what it must never print is a verdict block reading as an accusation against
 * an operator whose evidence we failed to check.
 *
 * On stderr, deliberately: a run whose stdout is redirected to a file must still
 * show, on the terminal, why that file holds no verdict.
 */
function skip(reason: string): void {
  console.error(`NOTE: ${reason}`)
  // "no verdict about its evidence" rather than "nothing above is true": the
  // collateral_unreachable path prints a full report first, and the bundle
  // inputs in it ARE observations. What is missing is the judgement.
  console.error('NOTE: no verdict about this node’s evidence was obtained.')
  process.exitCode = EXIT_COULD_NOT_RUN
}

function section(title: string): void {
  console.log(`\n${title}`)
}

function row(label: string, value: string): void {
  console.log(`  ${label.padEnd(24)}${value}`)
}

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v.length > 0 ? v : undefined
}

function obj(v: unknown): Record<string, unknown> | undefined {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : undefined
}

/**
 * Surfaces the node's own error code from an OpenAI-shaped error body, because
 * on this endpoint the code IS the answer: `attestation_disabled` (not in TEE
 * mode), `attestation_unavailable` (cold start, never minted) and
 * `stale_attestation` (older than 2× refresh) are three different bring-up
 * states that all look like "no bundle" from the outside.
 */
function describeErrorBody(text: string): string {
  try {
    const err = obj(obj(JSON.parse(text))?.error)
    const code = str(err?.code)
    const message = str(err?.message)
    if (code && message) return ` — ${code}: ${message}`
    if (code) return ` — ${code}`
    if (message) return ` — ${message}`
  } catch {
    // Not every failure mode answers in our own error shape: a gateway, a proxy
    // or a TLS-terminating LB in front of the node can return HTML. The status
    // line alone is still the useful half.
  }
  return ''
}

/**
 * Node's fetch reports every transport failure as the same bare
 * `TypeError: fetch failed` and hangs the real answer — ECONNREFUSED, DNS,
 * certificate, timeout — off `cause`. On a bring-up tool those are four
 * different next actions, so the cause is not optional decoration.
 */
function describeThrow(e: unknown): string {
  const cause = e instanceof Error && e.cause !== undefined ? ` (${String(e.cause)})` : ''
  return `${String(e)}${cause}`
}

/**
 * Joins a path onto a node base URL by CONCATENATION, which is what the rest of
 * the fleet does — `operator-details.ts` builds `${normalizeKey(base)}/v1/zs/…`
 * and the proxy's `joinAttestationURL` trims and concatenates the same way.
 *
 * `new URL(path, base)` is the obvious alternative and is wrong here: an
 * absolute path resolves against the ORIGIN, so a base URL carrying its own path
 * prefix (a node behind a reverse proxy) silently loses it and this harness
 * inspects a different endpoint than the app and the proxy would have fetched —
 * while printing a perfectly clean report about it.
 */
function joinNodeURL(base: string, path: string): string {
  return `${base.replace(/\/+$/, '')}${path.startsWith('/') ? path : `/${path}`}`
}

type Fetched = { ok: true; body: unknown } | { ok: false; reason: string }

/** Decodes a body the way `res.json()` does, which is how the app reads
 *  /v1/zs/details. */
const lenientJson = (bytes: ArrayBuffer): unknown => JSON.parse(new TextDecoder().decode(bytes))

/** The SDK's MAX_RESPONSE_BYTES, which its package root does not export. The
 *  app reads a bundle only this far, so a longer one never decodes there. */
const APP_BUNDLE_CAP = 256 * 1024

function decodeBundleAsApp(bytes: ArrayBuffer): TEEEvidenceBundle {
  if (bytes.byteLength > APP_BUNDLE_CAP) {
    throw new Error(
      `the body is ${bytes.byteLength} bytes; the app reads ${APP_BUNDLE_CAP} and refuses the rest`,
    )
  }
  return decodeEvidenceBundle(bytes)
}

async function getJson(
  url: string,
  label: string,
  decode: (bytes: ArrayBuffer) => unknown = lenientJson,
): Promise<Fetched> {
  let resp: Response
  try {
    resp = await fetch(url, {
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    })
  } catch (e) {
    return { ok: false, reason: `${label} is unreachable at ${url}: ${describeThrow(e)}` }
  }
  let bytes: ArrayBuffer
  try {
    bytes = await resp.arrayBuffer()
  } catch (e) {
    return { ok: false, reason: `${label} at ${url} closed mid-body: ${describeThrow(e)}` }
  }
  if (!resp.ok) {
    const text = new TextDecoder().decode(bytes)
    return {
      ok: false,
      reason: `${label} returned HTTP ${resp.status}${describeErrorBody(text)} (${url})`,
    }
  }
  try {
    return { ok: true, body: decode(bytes) }
  } catch (e) {
    // The bundle decoder names the cause itself (invalid UTF-8, a BOM, not
    // JSON, a field of the wrong type), and the proxy refuses each of them too.
    return {
      ok: false,
      reason: `${label} at ${url} returned a body that does not decode: ${describeThrow(e)}`,
    }
  }
}

/**
 * Where a context fact came from, which is what decides how much the verdict is
 * worth.
 *
 * `selfReported` is carried as its own field rather than inferred from `from`:
 * the warning below is keyed on it, and deriving it from the label would make
 * the honesty note vanish silently the first time someone reworded a string.
 */
interface Sourced<T> {
  readonly value: T
  readonly from: string
  readonly selfReported: boolean
}

// BigInt() also takes "-1", "0x2a" and surrounding whitespace. A negative id
// makes the binding throw, which the verdict would then blame on the node.
function decimalId(s: string): bigint | null {
  return /^\d+$/.test(s) ? BigInt(s) : null
}

/**
 * The operator id the verdict is bound to.
 *
 * `ZS_TEE_OPERATOR_ID` is the honest input — the id resolved from the chain,
 * which is what the app has. Falling back to the node's own `/v1/zs/details`
 * keeps the harness usable during bring-up but makes the `advertisement_mismatch`
 * arm self-satisfied, so the fallback is reported rather than silently taken.
 */
function resolveOperatorId(details: Record<string, unknown>): Sourced<bigint> | string {
  const fromEnv = str(process.env.ZS_TEE_OPERATOR_ID)
  if (fromEnv) {
    const value = decimalId(fromEnv)
    if (value === null) return `ZS_TEE_OPERATOR_ID=${fromEnv} is not a non-negative decimal integer`
    return { value, from: 'ZS_TEE_OPERATOR_ID (independent of this node)', selfReported: false }
  }
  const advertised = details.operator_id
  if (typeof advertised !== 'number') {
    return `${DETAILS_PATH} advertises no numeric operator_id, and ZS_TEE_OPERATOR_ID is unset`
  }
  // JSON.parse rounds past 2^53 and ids are uint64, so a large id arrives here
  // already wrong. Refusing beats hashing a rounded id into the binding and
  // reporting the key_binding_mismatch that follows as if the node caused it.
  if (!Number.isSafeInteger(advertised)) {
    return `${DETAILS_PATH} advertised operator_id ${advertised}, which JSON.parse cannot represent exactly — set ZS_TEE_OPERATOR_ID`
  }
  return {
    value: BigInt(advertised),
    from: `${DETAILS_PATH} (node-authored, NOT chain-verified)`,
    selfReported: true,
  }
}

/**
 * The node id that rides the 9.9 aux binding.
 *
 * Same caveat as `resolveOperatorId`: the app takes this from a chain-resolved
 * catalog row, and this harness falls back to the node's own `/v1/zs/details`.
 * A node id the node reports itself is whatever id its own quote was minted
 * over, so the aux check passes by construction and cannot catch a sibling
 * node's quote. `reportContext` warns when that happens; ZS_TEE_NODE_ID closes
 * it.
 */
function resolveNodeId(details: Record<string, unknown>): Sourced<bigint> | string {
  const fromEnv = str(process.env.ZS_TEE_NODE_ID)
  if (fromEnv) {
    const value = decimalId(fromEnv)
    if (value === null) return `ZS_TEE_NODE_ID=${fromEnv} is not a non-negative decimal integer`
    return { value, from: 'ZS_TEE_NODE_ID (independent of this node)', selfReported: false }
  }
  const advertised = details.node_id
  if (typeof advertised !== 'number') {
    return `${DETAILS_PATH} advertises no numeric node_id, and ZS_TEE_NODE_ID is unset`
  }
  if (!Number.isSafeInteger(advertised)) {
    return `${DETAILS_PATH} advertised node_id ${advertised}, which JSON.parse cannot represent exactly — set ZS_TEE_NODE_ID`
  }
  return {
    value: BigInt(advertised),
    from: `${DETAILS_PATH} (node-authored, NOT chain-verified)`,
    selfReported: true,
  }
}

/**
 * The age recipient the evidence must be bound to.
 *
 * In the app this is signature-verified against the operator's on-chain Ed25519
 * key before it is ever sealed to (the SDK registry's probe). This harness does no
 * chain work, so `ZS_TEE_EPHEMERAL_PUBKEY` is how a real one gets in; without
 * it the key binding is checked against the key the NODE nominated, which the
 * hardware signature still pins but which nothing ties to the operator's
 * on-chain identity.
 *
 * There is deliberately no third fallback to `bundle.node_pubkey`: that would
 * make step 1 and step 5 compare the bundle against itself and still print a
 * clean verdict — the well-formed wrong answer SPEC §3e warns about.
 */
function resolveEphemeral(details: Record<string, unknown>): Sourced<string> | string {
  const fromEnv = str(process.env.ZS_TEE_EPHEMERAL_PUBKEY)
  if (fromEnv) {
    return {
      value: fromEnv,
      from: 'ZS_TEE_EPHEMERAL_PUBKEY (independent of this node)',
      selfReported: false,
    }
  }
  const advertised = str(details.ephemeral_age_pubkey)
  if (!advertised) {
    return `${DETAILS_PATH} advertises no ephemeral_age_pubkey, and ZS_TEE_EPHEMERAL_PUBKEY is unset`
  }
  return {
    value: advertised,
    from: `${DETAILS_PATH} (node-authored, NOT chain-verified)`,
    selfReported: true,
  }
}

function reportContext(
  operatorId: Sourced<bigint>,
  nodeId: Sourced<bigint>,
  ephemeral: Sourced<string>,
  allowStub: boolean,
  pccsUrl: string | undefined,
): void {
  section('context — what the verdict below is worth')
  row('operator id', `${operatorId.value}  ← ${operatorId.from}`)
  row('node id', `${nodeId.value}  ← ${nodeId.from}`)
  row('ephemeral recipient', `${ephemeral.value}`)
  row('', `← ${ephemeral.from}`)
  if (allowStub) row('allow stub', 'true  ← ZS_TEE_ALLOW_STUB (a stub bundle measures nothing)')
  if (pccsUrl) row('pccs', `${pccsUrl}  ← ZS_TEE_PCCS_URL`)
  const selfReported = [
    operatorId.selfReported ? 'operator id' : '',
    nodeId.selfReported ? 'node id' : '',
    ephemeral.selfReported ? 'ephemeral recipient' : '',
  ].filter(Boolean)
  if (selfReported.length > 0) {
    const named = new Intl.ListFormat('en', { type: 'conjunction' }).format(selfReported)
    console.log(
      `\n  NOTE: ${named} came from the node itself, so the checks that\n` +
        '  cross-reference them are satisfied by construction. The hardware signature still\n' +
        '  pins the values the quote was minted over; what is NOT established is that these are\n' +
        '  the operator, node and key an app would have sealed to. Pass ZS_TEE_OPERATOR_ID,\n' +
        '  ZS_TEE_NODE_ID and ZS_TEE_EPHEMERAL_PUBKEY from the chain to close that.',
    )
  }
}

/**
 * The bundle's `app_models` and `nonce`, which the aux binding hashes along
 * with the posture and the upstream block (printed by reportPosture). The tags aux_binding_mismatch,
 * happ_preimage_missing and happ_preimage_invalid do not say which entry is
 * wrong, so an operator compares this list against `/v1/zs/details`. Printed
 * on a pass too, since it is then the signed catalog.
 */
function reportAttestedCatalog(bundle: TEEEvidenceBundle): void {
  section(
    'published model set (app_models): covered by the quote only if the verdict below verifies',
  )
  const models = bundle.app_models
  if (models === undefined || (Array.isArray(models) && models.length === 0)) {
    // A node marshals an empty list by omitting the key, so absent and empty
    // are the same claim. The verdict below says whether the quote agrees.
    row('app_models', 'none  (an empty catalog: pending at boot, or the node serves nothing)')
  } else if (!Array.isArray(models)) {
    row('app_models', 'not a list')
  } else {
    // The node's JSON as decoded: the point of the section is to show what
    // arrived when the verdict says it was wrong.
    for (const entry of models as unknown[]) {
      if (typeof entry !== 'object' || entry === null) {
        row('<entry>', 'not an object')
        continue
      }
      const m = entry as Record<string, unknown>
      row(
        String(m.model_id ?? '<missing id>'),
        `${weightsStateName(m.weights_state)}  ${m.weights_digest || '(no digest)'}${m.source ? `  ← ${m.source}` : ''}`,
      )
    }
  }
  row('nonce', bundle.nonce ? JSON.stringify(bundle.nonce) : 'none  (the challenge slot is unused)')
}

// Same names as Go's WeightsState.String, so both inspect tools name weights
// states the same way.
function weightsStateName(s: unknown): string {
  switch (s) {
    case WeightsState.Measured:
      return 'measured'
    case WeightsState.Declared:
      return 'declared'
    case WeightsState.Unverifiable:
      return 'unverifiable'
    default:
      return `unknown(${String(s)})`
  }
}

function reportVerdict(verdict: Verdict, bundle: TEEEvidenceBundle): void {
  section('verdict')
  row('pass', String(verdict.pass))
  // A stub bundle carries no quote and no event log, so `pass: true` is a
  // statement about a dev fixture. The counter-signals — `allow stub` in the
  // context block and `stub` under bundle inputs — are both far enough away on
  // screen that the boolean reads unqualified without this line.
  if (bundle.stub === true) {
    row('', 'STUB BUNDLE — no quote, no chain, no replay: this verifies nothing measured')
  }
  if (verdict.failureTag) row('failure tag', verdict.failureTag)
  row('verifier', verdict.verifierId)
  row(
    'attested at',
    verdict.attestedAt ? new Date(verdict.attestedAt).toISOString() : '(none / unparseable)',
  )
  // Deliberately not "(the chain step did not run)": the field is also absent
  // when the chain verifier THREW, which is the opposite situation.
  const advisories = verdict.detail?.advisoryIds
  row('tcb status', verdict.detail?.tcbStatus ?? '(not reported)')
  row('advisories', advisories && advisories.length > 0 ? advisories.join(', ') : 'none')
}

function reportMeasurementChecks(verdict: Verdict): void {
  section('measurement checks — which known-good references actually ran')
  // Set only on a passing dstack verdict.
  const checks = verdict.detail?.measurementChecks
  row('osImage', String(checks?.osImage ?? false))
  row('composeRelease', String(checks?.composeRelease ?? false))
  row('composeHash', String(checks?.composeHash ?? false))
  // The conjunction `teeMeasurementChecked` in tee-attestation.ts computes,
  // which is what the app's `attested` status rests on. Restated rather than
  // imported: that module brings React and the relay router with it.
  row(
    'measurementChecked',
    String(verdict.pass && checks?.osImage === true && checks.composeRelease === true),
  )

  // READ THE DEV-AWARE FUNCTIONS, NOT THE SDK'S LISTS. The verifier resolves
  // `trustedOSImageDigests()` and `composePolicyForBundle()`, so printing the
  // SDK's lists instead reports a narrower reference set than the one the
  // verdict above was actually reached with — in the single tool a developer
  // runs to decide whether to trust a node. A release record adds that one
  // release to them for the check, and is not in these counts.
  const policy = composePolicyForBundle()
  const dev = devTeeOverrides()

  section('this build’s references')
  row('production OS images', `${trustedOSImageDigests().length}`)
  row('compose skeletons', `${policy.trustedComposeSkeletons?.length ?? 0}`)
  row('node images', `${policy.trustedNodeImages?.length ?? 0}`)
  row('enforce skeleton', String(policy.enforceComposeSkeleton === true))

  if (dev) {
    // Loud and itemised: a verdict reached with locally-added references is not
    // the verdict a payer's browser would reach, and the counts alone do not
    // say so.
    section('DEV OVERRIDE ACTIVE — these references are NOT published')
    console.log(
      '  VITE_ZS_DEV_TEE_UNPUBLISHED is set, so the counts above include local\n' +
        '  additions. A stock client would NOT reach the verdict above. Added:',
    )
    for (const [label, values] of [
      ['os images', dev.osImages],
      ['pre-launch digests', dev.preLaunchDigests],
      ['compose skeletons', dev.composeSkeletons],
      ['node images', dev.nodeImages],
    ] as const) {
      if (values.length > 0) row(`  ${label}`, values.join(', '))
    }
  }
  // Read off the policy rather than written as a fixed expectation, so the note
  // appears only in a build where the release match is really off.
  if (policy.enforceComposeSkeleton !== true) {
    // SPEC §3e requires populated lists with the flag off be surfaced as a
    // defect in the VERIFIER, not read as a lenient policy: they perform no
    // check while looking configured.
    console.log(
      '\n  NOTE: THIS BUILD IS MISCONFIGURED — the compose policy does not enforce the\n' +
        '  release match, so `composeRelease` above says nothing about this node.\n' +
        '  The SDK’s defaultComposePolicy() enforces it; check composePolicyForBundle().',
    )
  }
}

function reportViolations(verdict: Verdict): void {
  const violations = verdict.detail?.composeViolations
  if (!violations || violations.length === 0) return
  section('compose violations — which rules the measured document broke')
  for (const code of violations) row(code, '')
}

function reportMeasurements(verdict: Verdict): void {
  section('measurements — recovered from the RTMR3 replay, never read off a field')
  const m = verdict.detail?.measurements
  if (!m) {
    // Three states land here and they are not the same story: a replay that
    // never ran, one that ran and failed (both carry a failure tag), and a PASS
    // from a path with nothing to replay — the stub arm. Pointing a reader at a
    // "failure tag above" that does not exist is the version of this that got
    // written first.
    row(
      '(none)',
      verdict.failureTag
        ? 'not recovered — see the failure tag above'
        : 'none to recover — this verdict came from a path that runs no replay',
    )
    return
  }
  row('compose-hash', m.composeHash ?? '(absent)')
  row('os-image-hash', m.osImageHash ?? '(absent)')
  row('app-id', m.appId ?? '(absent)')
  row('instance-id', m.instanceId ?? '(absent)')
}

/**
 * Facts about the BUNDLE, kept apart from the verdict on purpose.
 *
 * `measurementChecks.composeRelease` is false for three causes a caller cannot
 * distinguish, and this is the one of them that is directly observable: whether
 * the node published the preimage at all. Reporting the input is not the same as
 * re-deriving the verdict, and the harness must not do the second.
 */
function reportBundleInputs(bundle: TEEEvidenceBundle): void {
  section('bundle inputs')
  row('mode', bundle.mode || '(absent)')
  row('stub', String(bundle.stub === true))
  // A non-positive or absent cadence advertises no rule of its own and falls
  // back to the verifier's ceiling — it is NOT a skip, and saying so is the
  // whole job of this row: an operator debugging a `stale_evidence` refusal
  // reads this line to find out which bound rejected them. The ceiling is
  // rendered FROM the constant, never spelled as a literal here: a diagnostic
  // that names a different number than the verifier applies is worse than one
  // that names none.
  const ceilingLabel = `${EVIDENCE_MAX_AGE_CEILING_MS / 60_000}m ceiling`
  row(
    'refresh_seconds',
    bundle.refresh_seconds > 0
      ? `${bundle.refresh_seconds} (window = min(2x, ${ceilingLabel}))`
      : `${bundle.refresh_seconds} — no cadence advertised, bounded by the ${ceilingLabel}`,
  )
  row(
    'app_compose',
    bundle.app_compose
      ? `present (${new TextEncoder().encode(bundle.app_compose).length} bytes)`
      : 'absent — the compose content check had nothing to read',
  )
  // Read only when the image is not on this build's lists, so a missing one
  // explains a `measurement_mismatch` for a new release and nothing else.
  row(
    'release_record',
    bundle.release_record
      ? `present (${bundle.release_record.length} chars)`
      : 'absent — only a release on this build’s lists can pass',
  )
  row('event_log', bundle.event_log ? `present (${bundle.event_log.length} chars)` : 'absent')
  row(
    'cpu_report',
    bundle.cpu_report ? `present (${bundle.cpu_report.length} chars b64)` : 'absent',
  )
}

/**
 * The bundle's posture and upstream_attestation, printed on a refusal too:
 * posture_upstream_unverifiable is decided by exactly these two, and a change
 * to either is an aux_binding_mismatch, so an operator needs to see both.
 */
function reportPosture(bundle: TEEEvidenceBundle): void {
  section(
    'posture and upstream — signed into the aux binding; covered only if the verdict above verifies',
  )
  const p: unknown = bundle.posture
  if (p === undefined || p === null) {
    row('(none)', 'the node makes no claim about where plaintext comes to rest')
  } else if (typeof p !== 'object' || Array.isArray(p)) {
    row('(malformed)', JSON.stringify(p))
  } else {
    const r = p as Record<string, unknown>
    for (const key of [
      'plaintext_terminates',
      'upstream_base_url',
      'zero_retention',
      'upstream_attested',
      'image_upstream_base_url',
    ]) {
      row(key, r[key] === undefined ? '(absent)' : JSON.stringify(r[key]))
    }
  }
  const ua = bundle.upstream_attestation
  row(
    'upstream_attestation',
    ua === undefined || ua === null
      ? 'absent — a non-xAI named upstream is refused without it'
      : `${upstreamAttested(ua) ? 'present' : 'present, but its protocol is not recognized and does not count'}: ${JSON.stringify(ua)}`,
  )
}

function reportProxySplit(): void {
  console.log(
    '\nA proxy on its default zs.tee config reaches the same verdict: both check the\n' +
      "compose against the SDK's release lists, and then the node's signed release\n" +
      'record. A proxy user can narrow that with `trusted_compose_hashes`, a hand-set\n' +
      'pin on whole-deployment hashes, or by setting their own release lists, which\n' +
      'turns records off. A node outside either passes here and fails there.',
  )
}

function usage(): void {
  console.error('usage: pnpm run tee:inspect <node-base-url>   (or set ZS_TEE_NODE_URL)')
  console.error('')
  console.error('  ZS_TEE_OPERATOR_ID       chain-resolved operator id')
  console.error('  ZS_TEE_EPHEMERAL_PUBKEY  signature-verified ephemeral age recipient')
  console.error('  ZS_TEE_ALLOW_STUB=1      accept a stub bundle (dev nodes only)')
  console.error('  ZS_TEE_PCCS_URL          override the default PCCS mirror')
}

async function main(): Promise<void> {
  const raw = process.argv[2] ?? process.env.ZS_TEE_NODE_URL
  if (!raw) {
    usage()
    return skip('no node URL given')
  }
  let parsed: URL
  try {
    parsed = new URL(raw)
  } catch {
    usage()
    return skip(`${raw} is not a URL`)
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    usage()
    return skip(`${raw} is not an http(s) URL`)
  }
  // The string, not `parsed.origin`: the origin drops a path prefix, and every
  // URL below is built from this value, so printing the origin would name a base
  // the run did not use.
  const base = raw.replace(/\/+$/, '')

  console.log(`node                      ${base}`)

  const detailsRes = await getJson(joinNodeURL(base, DETAILS_PATH), DETAILS_PATH)
  if (!detailsRes.ok) return skip(detailsRes.reason)
  const details = obj(detailsRes.body)
  if (!details) return skip(`${DETAILS_PATH} did not return a JSON object`)

  // No advertisement, no verification. Synthesizing one from the bundle's own
  // `mode` would turn the advertisement cross-check into a comparison of the
  // node against itself, and it would still print a clean verdict — so a node
  // that is simply not in TEE mode is a skip, not a failure.
  const tee = obj(details.tee)
  const advertisedMode = str(tee?.mode)
  if (!tee || !advertisedMode) {
    return skip(`${DETAILS_PATH} advertises no tee block — this node is not in confidential mode`)
  }
  const advertised: TEEAdvertisement = {
    mode: advertisedMode,
    attested_at: str(tee.attested_at),
    evidence_url: str(tee.evidence_url),
  }

  const operatorId = resolveOperatorId(details)
  if (typeof operatorId === 'string') return skip(operatorId)
  const nodeId = resolveNodeId(details)
  if (typeof nodeId === 'string') return skip(nodeId)
  const ephemeral = resolveEphemeral(details)
  if (typeof ephemeral === 'string') return skip(ephemeral)

  // The SDK's join, which the app's fetch uses, so this inspects the endpoint a
  // browser with privacy mode off would fetch. With it on, a relay always
  // fetches the standard path.
  const evidenceUrl = joinAttestationUrl(base, advertised.evidence_url ?? '')
  console.log(`evidence                  ${evidenceUrl}`)
  console.log(
    `advertised mode           ${advertised.mode}${advertised.attested_at ? `  (attested_at ${advertised.attested_at})` : ''}`,
  )

  // Decoded as Go decodes it, which is what the app does: a lenient decode
  // would inspect a body the proxy never verifies.
  const evidenceRes = await getJson(evidenceUrl, 'the evidence endpoint', decodeBundleAsApp)
  if (!evidenceRes.ok) return skip(evidenceRes.reason)
  const bundle = evidenceRes.body as TEEEvidenceBundle

  const allowStub = process.env.ZS_TEE_ALLOW_STUB === '1'
  const pccsUrl = str(process.env.ZS_TEE_PCCS_URL)

  reportContext(operatorId, nodeId, ephemeral, allowStub, pccsUrl)
  reportAttestedCatalog(bundle)

  let verdict: Verdict
  try {
    verdict = await buildTeeVerifier({ allowStub, pccsUrl }).verify(advertised, bundle, {
      operatorId: operatorId.value,
      nodeId: nodeId.value,
      ephemeralRecipientPubkey: ephemeral.value,
    })
  } catch (e) {
    // The verifier returns a tagged verdict for everything it anticipates, so a
    // throw is a malformed bundle reaching a path with no arm for it. That is
    // not a verdict, and printing one here would be inventing it.
    return skip(`the verifier threw on this bundle: ${describeThrow(e)}`)
  }

  // CHECKED BEFORE ANYTHING IS PRINTED. `collateral_unreachable` is a
  // well-formed failure verdict, and printing the verdict block for it puts
  // `pass: false` on stdout against an operator whose evidence we never
  // managed to check — the accusation the verifier keeps a separate failure
  // tag to avoid making. The retraction cannot live on stderr alone, because a
  // redirected stdout keeps the accusation and drops the retraction.
  if (verdict.failureTag === 'collateral_unreachable') {
    section('no verdict — OUR dependency failed, not this node')
    console.log('  The PCCS collateral fetch did not complete, so the vendor-chain step never')
    console.log('  ran and nothing after it was evaluated. This says nothing about this node.')
    reportBundleInputs(bundle)
    return skip(
      'the chain step could not fetch PCCS collateral — that is OUR outage, not evidence about this node',
    )
  }

  reportVerdict(verdict, bundle)
  reportMeasurementChecks(verdict)
  reportViolations(verdict)
  reportMeasurements(verdict)
  reportBundleInputs(bundle)
  reportPosture(bundle)
  reportProxySplit()
  process.exitCode = EXIT_REPORTED
}

try {
  await main()
} catch (e) {
  console.error('tee:inspect FAILED:', e)
  process.exitCode = 1
}
