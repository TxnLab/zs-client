// Interim privacy guardrails for connector turns — cheap POC rules, not the
// final posture. Three gates:
//
//   1. Exfiltration: no web tools on a turn that offers connector tools, or in
//      a conversation that has ever called one. Models echo connector results
//      into answer text, which is replayed, so injected text outlives its turn.
//   2. Attested-only: connector tools only on a node this browser attested AND
//      whose operator can't read the content: it stays on the node, or goes to
//      one named upstream with confirmed zero retention (posture rev 3). A
//      conversation that already used connectors refuses a node that fails the
//      same test, before payment.
//   3. Model denylist: model families with observed connector failures
//      (gemini-3.8-flash never answered a multi-step connector turn). Every
//      other tool-capable model is offered connectors.
//
// One pure decision, shared by the pipeline and the composer, so what the
// composer says and prices is what the wire carries. Reached only by dynamic
// import (or a hook chosen from the literal build flag), so a build without
// connectors carries none of it.

import { recordJournalEvent } from '../diagnostics/journal.ts'
import { parseModelName } from '../operators/model-name.ts'
import {
  connectorVerdictForNode,
  connectorVerdictQualifies,
  type ConnectorVerdict,
} from '../operators/tee-attestation.ts'
import type { TEEStatus } from '@txnlab/zerosignal'
import type { AttestedDestination } from './approvals/turn-store.ts'
import {
  getConnectorSettings,
  setConnectorSetting,
  subscribeConnectorSettings,
} from './settings.ts'

/**
 * Model families that fail connector turns, by `connectorModelFamily`. A
 * denylist rather than an allowlist: on a decentralized network an allowlist
 * excludes every operator's
 * model nobody has tested. Matched by family because the same model reaches
 * the catalog under per-operator ids (`google/gemini-3.8-flash`,
 * `Gemini-3.8-Flash-FP8`, …).
 */
export const CONNECTOR_MODEL_DENYLIST: readonly string[] = [
  // Calls withdrawn tools in the final round, so it never answers a
  // multi-step connector turn (seen in browser testing).
  'gemini-3.8-flash',
]

// ---------------------------------------------------------------------------
// The switches. `suppressWeb` is a device-level dev switch: it exists only to
// run the injection test on /dev/connectors with web tools live, and the taint
// rule is fixed on for users (posture rule 3). `attestedOnly` is the user's
// Private connectors setting, per profile (settings.ts).

export interface GuardSwitches {
  /** Default ON. OFF exists only to run the injection test with web tools live. */
  suppressWeb: boolean
  /** Private connectors (attested nodes only). Default OFF: opt-in during Beta. */
  attestedOnly: boolean
}

const SUPPRESS_WEB_KEY = 'hayai:connectorGuard:suppressWeb'

export const GUARD_SWITCH_CHANGE_EVENT = 'zs:connector-guard-changed'

function readRaw(key: string): string | null {
  try {
    return localStorage.getItem(key)
  } catch {
    return null
  }
}

export function getGuardSwitches(): GuardSwitches {
  return {
    // Only an explicit '0' disables: an unreadable store keeps the rule on.
    suppressWeb: readRaw(SUPPRESS_WEB_KEY) !== '0',
    attestedOnly: getConnectorSettings().privateConnectors,
  }
}

export function setGuardSwitch(name: keyof GuardSwitches, on: boolean): void {
  if (name === 'attestedOnly') {
    setConnectorSetting('privateConnectors', on)
    return
  }
  try {
    localStorage.setItem(SUPPRESS_WEB_KEY, on ? '1' : '0')
  } catch {
    // A blocked store leaves the default in force.
  }
  if (typeof window !== 'undefined') window.dispatchEvent(new Event(GUARD_SWITCH_CHANGE_EVENT))
}

/**
 * The operator-independent family of a wire model id: org, quantization,
 * variant and format tokens dropped (model-name.ts), plus a router's trailing
 * `:tag` (`:free`). Distinct models stay distinct: `gemini-3.8-flash-lite` is
 * not `gemini-3.8-flash`.
 */
export function connectorModelFamily(modelId: string): string {
  // Only the last path segment names the model: a router id nests the vendor
  // org under its own (`openrouter/google/gemini-3.8-flash`).
  const untagged = modelId.trim().replace(/:[a-z0-9-]+$/i, '')
  const name = untagged.slice(untagged.lastIndexOf('/') + 1)
  const base = (parseModelName(name).base ?? name).toLowerCase()
  // Release and packaging suffixes model-name.ts keeps: a dated or numbered
  // snapshot (`-001`, `-2026-05-01`), a preview channel, a quant format it
  // doesn't know (`-exl3`, `-w4a16`). The same model, not a sibling; a named
  // sibling (`-lite`, `-pro`) keeps its name.
  let family = base
  for (;;) {
    const next = family.replace(RELEASE_SUFFIX, '')
    if (next === family) return family
    family = next
  }
}

const RELEASE_SUFFIX =
  /-(\d{3}|\d{4}(-\d{2}){0,2}|\d{8}|preview|exp|experimental|latest|exl\d|w\d+a\d+|mlx|nf4|int\d+)$/

export function isConnectorModelDenied(modelId: string | null): boolean {
  return modelId !== null && CONNECTOR_MODEL_DENYLIST.includes(connectorModelFamily(modelId))
}

// ---------------------------------------------------------------------------
// The decision.

export type GuardReason =
  | 'offered'
  | 'not-requested'
  | 'tools-unsupported'
  | 'model-denied'
  | 'not-attested'
  | 'tainted-not-attested'

export interface GuardInput {
  /** A connector is on in this chat (its `activeConnectors`). */
  requested: boolean
  /** The conversation already called a connector tool (`messagesUseConnectors`). */
  tainted: boolean
  modelId: string | null
  modelSupportsTools: boolean
  /** The summariser path: no tools at all, but it still carries the history. */
  suppressTools: boolean
  verdict: ConnectorVerdict
  switches: GuardSwitches
}

export interface GuardDecision {
  /** Connector tools may be offered (whether any are loaded is the caller's). */
  gatesPass: boolean
  /** The conversation must not be sent to this node at all. */
  refuseTurn: boolean
  reason: GuardReason
  attestedGate: 'off' | ConnectorVerdict
  modelDenied: boolean
}

export function decideConnectorGuardrails(input: GuardInput): GuardDecision {
  const { switches } = input
  const modelDenied = isConnectorModelDenied(input.modelId)
  const attestedGate: GuardDecision['attestedGate'] = switches.attestedOnly ? input.verdict : 'off'
  const decision = (
    gatesPass: boolean,
    reason: GuardReason,
    refuseTurn = false,
  ): GuardDecision => ({
    gatesPass,
    refuseTurn,
    reason,
    attestedGate,
    modelDenied,
  })
  // First, and ahead of the tools checks: the summariser has no tools but sends
  // the whole history, echoed connector content included.
  const qualifies = connectorVerdictQualifies(input.verdict)
  if (switches.attestedOnly && input.tainted && !qualifies) {
    return decision(false, 'tainted-not-attested', true)
  }
  if (input.suppressTools || !input.modelSupportsTools) return decision(false, 'tools-unsupported')
  if (!input.requested) return decision(false, 'not-requested')
  if (modelDenied) return decision(false, 'model-denied')
  if (switches.attestedOnly && !qualifies) {
    return decision(false, 'not-attested')
  }
  return decision(true, 'offered')
}

/** The exfiltration rule. `connectorToolsOffered` is what actually rides this
 *  turn's tools[], after the gates — not what the user switched on. */
export function webToolsSuppressed(
  switches: GuardSwitches,
  tainted: boolean,
  connectorToolsOffered: boolean,
): boolean {
  return switches.suppressWeb && (tainted || connectorToolsOffered)
}

// ---------------------------------------------------------------------------
// What the model is told (posture rule 8): a short system-side line for each
// capability this attempt withholds, so it explains truthfully instead of
// improvising ("I don't have access to your files", "publish it publicly").
//
// Never a vendor name. The block goes to whichever node serves the attempt,
// often one whose operator can read it, so naming a withheld connector would tell it
// which apps the user has connected — the very detail Private connectors keeps
// off such nodes. The builder is handed flags only, so it can't name one. The
// chips and + menu name them for the user.

export const CONNECTOR_STATUS_LINES = {
  webTainted:
    "Web search is off because this conversation used the user's connectors. A new " +
    'conversation has web search.',
  webActive: 'Web search is off while connectors are on in this conversation.',
  model:
    "Some of the user's connectors aren't available with this model. Another model can use them.",
  privateNoNode:
    "The user's connectors are paused: the user allows them only on attested nodes, and none " +
    'can run them right now.',
  privateOtherNode:
    "The user's connectors are paused: the user allows them only on attested nodes, and this " +
    "node doesn't qualify.",
  reconnect:
    "One of the user's connectors needs reconnecting. The user can reconnect it from the + " +
    'menu or Settings → Connectors.',
  // Posture rule 4, said to the model so it doesn't offer to file, edit or
  // tidy something it can't.
  readOnly:
    "The user's connectors are read-only: you can look things up but can't create, edit or " +
    'delete anything in them.',
  // Connector results are never kept (their outputs aren't saved), so a later
  // turn sees an answer with no lookup behind it, and a careful model
  // "corrects" it as invented, or guesses ids it can no longer see.
  history:
    "Earlier answers in this conversation used lookups in the user's connectors. Those " +
    "results aren't kept, so you can't see them here, but the answers were based on them. " +
    "Don't treat them as invented. Don't reuse ids from them either: look again if you need them.",
  // The round-1 spend guard took the tools off: a lookup is a round, and its
  // answer is another.
  balance:
    "The user's connectors are paused this turn: the balance covers an answer but not a " +
    'lookup and then an answer.',
} as const

export interface ConnectorStatusInput {
  /** This attempt's guardrails decision. */
  reason: GuardReason
  /** A connector is on in this chat. */
  requested: boolean
  tainted: boolean
  /** The exfiltration rule took the web tools off this attempt. */
  webSuppressed: boolean
  /** Without that rule the web tools would ride (the setting is on, the node offers them). */
  webWouldBeOffered: boolean
  /** A connector on in this chat was left out because it needs reconnecting. */
  reconnectNeeded: boolean
  /** Some node qualifies for Private connectors; picks which "paused" line applies. */
  privateNodeAvailable: boolean
  /** Connector tools ride this attempt's tools[] (after the gates, not just switched on). */
  connectorToolsOffered: boolean
  /** The history holds a connector call that ran (`messagesRanConnectors`). */
  connectorHistory?: boolean
  /** The spend guard withheld the connector tools: the balance can't pay a lookup and its answer. */
  balanceShort?: boolean
}

export function connectorStatusLines(input: ConnectorStatusInput): string[] {
  const lines = withheldLines(input)
  if (input.connectorHistory) lines.push(CONNECTOR_STATUS_LINES.history)
  return lines
}

function withheldLines(input: ConnectorStatusInput): string[] {
  const lines: string[] = []
  if (input.webSuppressed && input.webWouldBeOffered) {
    lines.push(input.tainted ? CONNECTOR_STATUS_LINES.webTainted : CONNECTOR_STATUS_LINES.webActive)
  }
  if (input.connectorToolsOffered) lines.push(CONNECTOR_STATUS_LINES.readOnly)
  if (!input.requested) return lines
  if (input.balanceShort) lines.push(CONNECTOR_STATUS_LINES.balance)
  switch (input.reason) {
    case 'model-denied':
    case 'tools-unsupported':
      lines.push(CONNECTOR_STATUS_LINES.model)
      break
    case 'not-attested':
      lines.push(
        input.privateNodeAvailable
          ? CONNECTOR_STATUS_LINES.privateOtherNode
          : CONNECTOR_STATUS_LINES.privateNoNode,
      )
      break
    case 'offered':
      if (input.reconnectNeeded) lines.push(CONNECTOR_STATUS_LINES.reconnect)
      break
  }
  return lines
}

/** The block appended to the system message, or '' when there is nothing to say. */
export function connectorStatusBlock(lines: readonly string[]): string {
  if (lines.length === 0) return ''
  // The lead is about what's withheld; a block that only says earlier
  // lookups happened withholds nothing.
  const withholds = lines.some((l) => l !== CONNECTOR_STATUS_LINES.history)
  return (
    '<connector_status>\n' +
    (withholds
      ? "Some capabilities are withheld in this conversation. If they matter, explain this plainly; don't suggest moving the user's data elsewhere to get around it.\n"
      : '') +
    lines.map((l) => `- ${l}`).join('\n') +
    '\n</connector_status>'
  )
}

/**
 * Request-body bytes the block adds, for the composer's estimate: the reserve
 * bounds the JSON body (2 bytes a token, like tools[]), where each newline is
 * the two bytes of its escape. Counted with the blank line that joins it to the
 * system message, which a chat turn always has (its date section).
 */
export function connectorStatusBytes(lines: readonly string[]): number {
  const block = connectorStatusBlock(lines)
  if (block === '') return 0
  // Minus the two quotes that aren't added: the text lands inside an existing string.
  return new TextEncoder().encode(JSON.stringify(`\n\n${block}`)).length - 2
}

/**
 * Whether any node could serve Private connectors: its verdict qualifies, and it
 * serves at least one model connectors can run on (tool-capable, as the pipeline
 * reads `toolUse`, and not on the denylist). Structural catalog rows (one per
 * node), as in `connectorVerdictForNode`.
 */
export function privateNodeAvailable(
  rows: ReadonlyArray<{
    operator: { id: bigint; nodeId: bigint; baseUrl: string }
    tee?: TEEStatus
    ephemeralRecipient?: string
    modelInfos: ReadonlyMap<string, { toolUse?: boolean }>
  }>,
): boolean {
  return rows.some(
    (r) =>
      r.tee !== undefined &&
      [...r.modelInfos].some(([id, m]) => m.toolUse !== false && !isConnectorModelDenied(id)) &&
      connectorVerdictQualifies(
        connectorVerdictForNode([r], {
          operatorId: r.operator.id,
          nodeId: r.operator.nodeId,
          recipient: r.ephemeralRecipient ?? '',
        }),
      ),
  )
}

// ---------------------------------------------------------------------------
// The pipeline's record of what it decided: journal metadata only.

export interface RecordedGuardDecision extends GuardDecision {
  modelId: string | null
  connectorToolsOffered: boolean
  webToolsSuppressed: boolean
}

/** Metadata only: never a tool name, argument or result. */
export function recordGuardDecision(
  conversationId: string | null,
  recorded: RecordedGuardDecision,
): void {
  recordJournalEvent({
    category: 'request',
    type: 'request:connector-guardrails',
    conversationId,
    payload: {
      connectorToolsOffered: recorded.connectorToolsOffered,
      webToolsSuppressed: recorded.webToolsSuppressed,
      reason: recorded.reason,
      attestedGate: recorded.attestedGate,
      modelDenied: recorded.modelDenied,
    },
  })
}

/**
 * Re-render on anything the composer's copy of the decision reads: the dev
 * switch, and the profile's Private connectors setting.
 */
export function subscribeGuard(onChange: () => void): () => void {
  const storage = (e: StorageEvent) => {
    if (e.key === SUPPRESS_WEB_KEY) onChange()
  }
  const offSettings = subscribeConnectorSettings(onChange)
  window.addEventListener(GUARD_SWITCH_CHANGE_EVENT, onChange)
  window.addEventListener('storage', storage)
  return () => {
    offSettings()
    window.removeEventListener(GUARD_SWITCH_CHANGE_EVENT, onChange)
    window.removeEventListener('storage', storage)
  }
}

// ---------------------------------------------------------------------------
// The tainted refusal's copy. It rides the pipeline's error, and the thread's
// refusal card (ui/composer-connectors.tsx) shows it once, in place of the turn.

/** The same refusal when the node's current key hasn't been checked yet, which
 *  a key rotation causes for a few seconds: the same node will pass shortly. */
export const TAINTED_PENDING_COPY =
  'This chat can only continue on an attested node. It used connectors, which are set to ' +
  "attested nodes only, and this node's key hasn't been checked yet. Nothing was sent or " +
  'charged. Try again in a moment.'

/** How long a turn waits for a node's pending check before deciding without it:
 *  the pre-turn re-check (operators/tee-recheck.ts) and the seal gate's wait
 *  (tee-attestation.ts, waitForConnectorVerdict). Long enough for a details and
 *  attestation probe, short enough that a send doesn't look stuck. */
export const CONNECTOR_VERDICT_WAIT_MS = 8_000

export const TAINTED_REFUSAL_COPY =
  'This chat can only continue on an attested node. It used connectors, which are set to ' +
  "attested nodes only, and this node doesn't qualify. Nothing was sent or charged."

/** The seal gate's refusal (seal-gate.ts): the key the node offered at the seal
 *  isn't cleared for connector content. Can follow a paid round, so "more". */
export const SEAL_REFUSED_COPY =
  "Couldn't continue on this node: this reply's connector content can only go to an attested " +
  "node, and this node's current key doesn't qualify. Nothing more was sent or charged."

/** The same when the key hasn't been checked yet: the node will pass shortly. */
export const SEAL_PENDING_COPY =
  "Couldn't continue on this node: its current key hasn't been checked yet, and connector " +
  'content only goes to attested nodes. Nothing more was sent or charged. Try again in a moment.'

// ---------------------------------------------------------------------------
// Where the attempt's connector content goes, for the review card (1i). Read
// from the verdict for the recipient actually sealed to, whatever the switch
// says: the switch decides refusal, while the card says what is true of this
// node. A passthrough verdict without a host to name keeps the operator line.

export function attestedDestination(
  verdict: ConnectorVerdict,
  upstreamHost: string | null,
): AttestedDestination | null {
  if (verdict === 'sealed-local') return { kind: 'sealed-local' }
  if (verdict === 'attested-passthrough' && upstreamHost) {
    return { kind: 'passthrough', upstreamHost }
  }
  return null
}

// ---------------------------------------------------------------------------
// The composer's view: the same decision, predicted for the next turn from what
// the composer knows. It says what the surfaces need (why connectors can't run
// here, whether web search is held off) and what the estimate must count.

/** Why the connectors on in this chat can't run on the next turn, if they can't. */
export type ConnectorsUnavailable = 'model' | 'private-no-node' | 'private-other-node'

export interface ComposerGuardInput {
  switches: GuardSwitches
  requested: boolean
  tainted: boolean
  /** Auto mode: the routed node is only known at send time. */
  autoMode: boolean
  /** The selected model, or Auto's representative. */
  modelId: string | null
  modelSupportsTools: boolean
  verdict: ConnectorVerdict
  /** Definitions loaded and ready (the byte count the estimate reads). */
  connectorToolsLoaded: boolean
  webSearchEnabled: boolean
  /** The node advertises the web tools, as the pipeline's `zsTools` would carry them. */
  webToolsAdvertised: boolean
  /** A connector on in this chat needs reconnecting. */
  reconnectNeeded: boolean
  privateNodeAvailable: boolean
  /** The history holds a connector call that ran. */
  connectorHistory?: boolean
}

export interface ComposerGuardView {
  gatesPass: boolean
  webToolsSuppressed: boolean
  /** Independent of whether any connector is on: the + menu says it before one is. */
  unavailable: ConnectorsUnavailable | null
  /** Bytes of the status block the next turn carries, for the estimate. */
  statusBytes: number
}

export function composerGuardView(input: ComposerGuardInput): ComposerGuardView {
  const base = {
    tainted: input.tainted,
    modelId: input.modelId,
    modelSupportsTools: input.modelSupportsTools,
    suppressTools: false,
    verdict: input.verdict,
    switches: input.switches,
  }
  const decision = decideConnectorGuardrails({ ...base, requested: input.requested })
  // The same decision as if a connector were on: what the + menu says before
  // the user switches one on.
  const asked = decideConnectorGuardrails({ ...base, requested: true })
  let unavailable: ConnectorsUnavailable | null = null
  if (asked.reason === 'model-denied' || asked.reason === 'tools-unsupported') {
    unavailable = 'model'
  } else if (asked.reason === 'not-attested' || asked.reason === 'tainted-not-attested') {
    if (!input.privateNodeAvailable) unavailable = 'private-no-node'
    // Auto picks the node at send time and may pick an attested one.
    else if (!input.autoMode) unavailable = 'private-other-node'
  }
  // What the pipeline will find in tools[]: the gates pass and definitions are loaded.
  const offered = decision.gatesPass && input.connectorToolsLoaded
  const suppressed = webToolsSuppressed(input.switches, input.tainted, offered)
  const statusBytes = connectorStatusBytes(
    connectorStatusLines({
      reason: decision.reason,
      requested: input.requested,
      tainted: input.tainted,
      webSuppressed: suppressed,
      webWouldBeOffered:
        input.webSearchEnabled && input.modelSupportsTools && input.webToolsAdvertised,
      reconnectNeeded: input.reconnectNeeded,
      privateNodeAvailable: input.privateNodeAvailable,
      connectorToolsOffered: offered,
      connectorHistory: input.connectorHistory ?? false,
    }),
  )
  return { gatesPass: decision.gatesPass, webToolsSuppressed: suppressed, unavailable, statusBytes }
}
