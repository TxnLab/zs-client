// Connector tools for the chat round loop: which ones a turn offers, and what
// running one returns. The pipeline, the composer's cost estimate and the dev
// page all read this module; the MCP SDK sits behind `import()` in
// mcp-runtime.ts and is only loaded once a vendor is enabled for chat.
//
// Which vendors a turn offers is the conversation's to say (its
// `activeConnectors`, switched on from the composer's + menu); this module
// only knows which of those are connected and loaded.
//
// Definitions are cached per tab. Building round 1 must not wait on a vendor's
// `initialize` + `tools/list` (Notion's initialize alone is 0.35–1.7 s), so the
// cache is warmed for the vendors on in the chat being viewed, when one is
// switched on, and again when a connection changes. Nothing warms at sign-in:
// a user who never turns a connector on pays nothing, and the local folder
// isn't re-walked on every sign-in. A turn that finds a vendor still warming
// waits a bounded moment for it, then goes without that vendor rather than
// stalling the turn.
//
// No module-level side effects: a build without the connectors flag must be
// able to drop this module although the pipeline imports it.

import { toast } from 'sonner'

import { recordJournalEvent } from '../diagnostics/journal.ts'
import type {
  ClientTool,
  ClientToolCall,
  ClientToolContext,
  RequestDecision,
  ReviewDecision,
  ToolApproval,
  ToolRefusal,
} from '../stream/client-tools.ts'
import { DEFAULT_MAX_OUTPUT_TOKENS } from '../stream/config.ts'
import {
  turnStore as defaultTurnStore,
  type AttestedDestination,
  type TurnStore,
} from './approvals/turn-store.ts'
import {
  CHAT_VENDOR_IDS,
  CONNECTOR_LABELS,
  parseConnectorToolName,
  type ChatVendorId,
} from './chat-allowlist.ts'
import {
  allowedChatCall,
  curateVendorTools,
  formatConnectorResult,
  toolsArrayBytes,
  withDefaultArgs,
  type CuratedTool,
} from './chat-definitions.ts'
import {
  CONNECTOR_TURN_MAX_CALLS,
  CONNECTOR_VENDOR_MAX_CALLS,
  createConnectorTurnBudget,
  decisionFor,
  type ConnectorTurnBudget,
  type RefusalReason,
} from './turn-budget.ts'
import { argRows, extractItems } from './chat-presenters.ts'
import { connectorsKey, type ConnectorsKey } from './codec-store.ts'
import { hasConnectorConnection } from './connection-store.ts'
import { onConnectionChanged } from './connectors-events.ts'
import { driveConfig } from './drive/config.ts'
import type { ConnectorRuntime, RuntimeFailure } from './mcp-runtime.ts'
import { getConnectorSettings, setTrustedEverywhere } from './settings.ts'
import type { ToolSummary } from './tool-policy.ts'

// Calls, rounds, result size, tool time and spend per turn are the turn
// budget's (turn-budget.ts). A tool's own cap defaults to its vendor's limit;
// a curated `maxCalls` only ever lowers it.
export { CONNECTOR_TURN_MAX_CALLS, CONNECTOR_VENDOR_MAX_CALLS }
export {
  CONNECTOR_MAX_ROUNDS,
  createConnectorTurnBudget,
  type ConnectorTurnBudget,
  type TurnSpend,
} from './turn-budget.ts'
/** How long a turn waits for a vendor still warming before going without it. */
export const WARM_WAIT_MS = 3_000
const CALL_TIMEOUT_MS = 30_000

/** What the model gets for a lookup the user declined, didn't answer, or didn't send. */
export const CONNECTOR_DECLINED_OUTPUT = 'The user declined this lookup.'

/** A turn's approval context: what the pipeline knows about this chat and attempt. */
export interface TurnApprovals {
  conversationId: string | null
  /** Connectors this chat always allows (its `trustedConnectors`). */
  chatTrusted: readonly ChatVendorId[]
  /** Save "Always allow in this chat" for a connector on the conversation. */
  onTrustChat?: (vendorId: ChatVendorId) => void
  /** Where an attested node sends results, so the review card drops the operator line (1i). */
  attested: AttestedDestination | null
  /** A review card said where results go: the rest of the attempt must keep
   *  that true, so the seal gate holds every later key to it (seal-gate.ts). */
  onAttestedReview?: () => void
}

export type VendorStatus = 'idle' | 'warming' | 'ready' | 'needs-reconnect' | 'error'

export interface VendorToolsView {
  status: VendorStatus
  tools: readonly CuratedTool[]
  /** Allowlisted tools the server no longer lists. */
  missing: readonly string[]
}

export type ConnectorToolsView = Readonly<Record<ChatVendorId, VendorToolsView>>

export interface ChatConnectorsDeps {
  /** The runtime serving a vendor: hosted MCP, or the local-folder runtime for `folder`. */
  runtime: (vendorId: ChatVendorId) => Promise<ConnectorRuntime>
  key: () => ConnectorsKey | null
  hasConnection: (key: ConnectorsKey, vendorId: ChatVendorId) => Promise<boolean>
  onNeedsReconnect: (vendorId: ChatVendorId, label: string) => void
  now?: () => number
  warmWaitMs?: number
  /** The cards' live state; the tab's own store unless a test passes one. */
  turnStore?: TurnStore
}

export { CONNECTOR_LABELS }

const IDLE: VendorToolsView = { status: 'idle', tools: [], missing: [] }

function failureText(
  label: string,
  failure: RuntimeFailure,
  vendorId?: ChatVendorId,
  retryAfterSec?: number,
): string {
  switch (failure) {
    case 'reauthorize':
      // The folder has no sign-in: its read permission lapsed (typically
      // after a browser restart), and only a click on Reconnect restores it.
      if (vendorId === 'folder') {
        return (
          'The local folder needs reconnecting (its access permission lapsed), so this call was ' +
          'not run. Tell the user to reconnect the folder, and answer without it.'
        )
      }
      // Google Drive tokens last about an hour and only a click renews one.
      if (vendorId === 'drive') {
        return (
          'Google Drive needs reconnecting (its Google sign-in expired), so this call was not ' +
          'run. Tell the user to reconnect Google Drive, and answer without it.'
        )
      }
      return (
        `The ${label} connector needs reconnecting (its sign-in expired or was revoked), so this ` +
        `call was not run. Tell the user to reconnect ${label}, and answer without it.`
      )
    case 'disconnected':
      return (
        `The ${label} connector is not connected or is turned off for this chat, so this call was not ` +
        'run. Tell the user, and answer without it.'
      )
    case 'timeout':
      return `${label} did not respond in time, so this call returned nothing. Answer from what you already have, and say that ${label} timed out if it matters.`
    case 'network':
      return `${label} could not be reached, so this call returned nothing. Answer from what you already have, and say that ${label} was unreachable if it matters.`
    case 'vendor-error':
      return `${label} returned an error for this call and no result. Answer from what you already have, or try once with different arguments.`
    case 'rate-limited':
      return (
        `${label} is limiting requests right now (a rate limit), so this call returned nothing` +
        (retryAfterSec !== undefined ? `; it asks to wait ${retryAfterSec} seconds` : '') +
        `. Don't call ${label} again this turn. Answer from what you already have, and tell ` +
        `the user ${label} was busy and what you couldn't check.`
      )
    case 'aborted':
      return 'This call was cancelled.'
  }
}

// Every refusal says the call didn't run, which limit stopped it, and that
// the answer must say what went unchecked: a refused lookup left unmentioned
// reads, to the user, as "nothing was there".
function refusalText(reason: RefusalReason, label: string, name: string): string {
  const answer =
    'Answer the user now from the results already returned, and say in your answer what ' +
    "you couldn't check."
  switch (reason) {
    case 'calls':
      return (
        `The limit of ${CONNECTOR_TURN_MAX_CALLS} connector lookups per turn is reached, so this ` +
        `${name} call was not run. Don't call connector tools again this turn. ${answer}`
      )
    case 'vendor-calls':
      return (
        `The limit of ${CONNECTOR_VENDOR_MAX_CALLS} ${label} lookups per turn is reached, so this ` +
        `${name} call was not run. Don't call ${label} tools again this turn. ${answer}`
      )
    case 'time':
      return (
        `This turn has used its time for connector lookups, so this ${name} call was not run. ` +
        `Don't call connector tools again this turn. ${answer}`
      )
    case 'rate-limited':
      return (
        `${label} is limiting requests right now (a rate limit), so this ${name} call was not ` +
        `run. Don't call ${label} again this turn. ${answer}`
      )
    case 'balance':
      return (
        "The user's balance doesn't cover reading more this turn and still answering, so this " +
        `${name} call was not run. Don't call connector tools again this turn. ${answer}`
      )
    case 'reading':
    case 'spend':
      return (
        `This turn's reading budget is used up, so this ${name} call was not run. Don't call ` +
        'connector tools again this turn. Answer the user now from what you have already read, ' +
        "and say in your answer what you didn't read."
      )
  }
}

function refusal(reason: RefusalReason, label: string, name: string): ToolRefusal {
  return { refused: decisionFor(reason), output: refusalText(reason, label, name) }
}

function parseArgs(raw: string): Record<string, unknown> | null {
  let args: unknown
  try {
    args = raw.trim() === '' ? {} : JSON.parse(raw)
  } catch {
    return null
  }
  return typeof args === 'object' && args !== null && !Array.isArray(args)
    ? (args as Record<string, unknown>)
    : null
}

function forceAnswerText(name: string, label: string): string {
  return (
    `No more ${label} lookups are available this turn, so this ${name} call was not run. Do not ` +
    `call ${name} again this turn. Answer the user now from the ${label} results already ` +
    "returned, and say in your answer what you couldn't check rather than guessing."
  )
}

export interface ChatConnectors {
  /** Load these vendors' definitions ahead of a turn (the chat's active set). */
  warm(vendors: readonly ChatVendorId[]): Promise<void>
  /**
   * The tools a turn offers: `vendors` (the chat's active set) that are
   * connected and loaded, sharing `limits` (the pipeline sizes it from the
   * model; a default one otherwise).
   */
  toolsForTurn(
    vendors: readonly ChatVendorId[],
    approvals?: TurnApprovals,
    limits?: ConnectorTurnBudget,
  ): Promise<ClientTool[]>
  reset(): void
  view(): ConnectorToolsView
  /** The definition bytes a turn offering `vendors` would carry — the composer estimate's term. */
  offeredBytes(vendors: readonly ChatVendorId[]): number
  /**
   * `vendors` that have a connection on this profile. A chat's list can name a
   * vendor that isn't connected here (disconnected since, or synced from a
   * device that has it), and such a vendor asks for nothing.
   */
  connectedAmong(vendors: readonly ChatVendorId[]): Promise<ChatVendorId[]>
  /** Last seen answer to "is it connected", or undefined before anything checked. */
  connection(vendorId: ChatVendorId): boolean | undefined
  subscribe(listener: () => void): () => void
}

export function createChatConnectors(deps: ChatConnectorsDeps): ChatConnectors {
  const now = deps.now ?? (() => performance.now())
  const warmWaitMs = deps.warmWaitMs ?? WARM_WAIT_MS
  const store = deps.turnStore ?? defaultTurnStore
  const listeners = new Set<() => void>()
  let view: ConnectorToolsView = { linear: IDLE, notion: IDLE, drive: IDLE, folder: IDLE }
  // Vendors some chat in this tab asked to warm; a connection change re-warms
  // only these.
  const wanted = new Set<ChatVendorId>()
  const connection = new Map<ChatVendorId, boolean>()
  const listed = new Map<ChatVendorId, ReadonlyMap<string, ToolSummary>>()
  const warming = new Map<ChatVendorId, Promise<void>>()
  // Bumped on reset/disconnect so a warm-up that finishes afterwards can't
  // resurrect tools for a connection that is gone.
  const generation = new Map<ChatVendorId, number>()
  const toasted = new Set<ChatVendorId>()
  let unlisten: (() => void) | null = null
  const loaded = new Map<ChatVendorId, Promise<ConnectorRuntime>>()

  const gen = (v: ChatVendorId) => generation.get(v) ?? 0
  // A failed chunk load isn't cached, so the next call retries it.
  const runtime = (v: ChatVendorId): Promise<ConnectorRuntime> => {
    const cached = loaded.get(v)
    if (cached) return cached
    const next = deps.runtime(v).catch((err: unknown) => {
      if (loaded.get(v) === next) loaded.delete(v)
      throw err
    })
    loaded.set(v, next)
    return next
  }

  function set(v: ChatVendorId, next: VendorToolsView): void {
    view = { ...view, [v]: next }
    for (const l of listeners) l()
  }

  function noteConnection(v: ChatVendorId, on: boolean): void {
    if (connection.get(v) === on) return
    connection.set(v, on)
    for (const l of listeners) l()
  }

  async function isConnected(key: ConnectorsKey, v: ChatVendorId): Promise<boolean> {
    let on = false
    try {
      on = await deps.hasConnection(key, v)
    } catch {
      on = false
    }
    noteConnection(v, on)
    return on
  }

  function clear(v: ChatVendorId): void {
    generation.set(v, gen(v) + 1)
    listed.delete(v)
    warming.delete(v)
    if (view[v] !== IDLE) set(v, IDLE)
  }

  function forget(v: ChatVendorId): void {
    clear(v)
    toasted.delete(v)
    connection.delete(v)
    // Only a runtime that was ever loaded has a session to close.
    void loaded
      .get(v)
      ?.then((r) => r.reset(v))
      .catch(() => {})
  }

  function needsReconnect(v: ChatVendorId): void {
    listed.delete(v)
    set(v, { status: 'needs-reconnect', tools: [], missing: [] })
    if (!toasted.has(v)) {
      toasted.add(v)
      deps.onNeedsReconnect(v, CONNECTOR_LABELS[v])
    }
  }

  // A profile switch resets the whole cache (state/provider.tsx), so only a
  // connection change needs listening for here.
  function listen(): void {
    if (unlisten || typeof window === 'undefined') return
    unlisten = onConnectionChanged((vendorId) => {
      const v = CHAT_VENDOR_IDS.find((id) => id === vendorId)
      if (!v) return
      forget(v)
      if (wanted.has(v)) void warm(v)
    })
  }

  function warm(v: ChatVendorId): Promise<void> {
    listen()
    const pending = warming.get(v)
    if (pending) return pending
    // A refused grant stays refused until the user reconnects (a connection
    // event resets it); retrying every turn would only hammer the vendor.
    if (view[v].status === 'ready' || view[v].status === 'needs-reconnect') return Promise.resolve()
    const key = deps.key()
    if (!key) return Promise.resolve()
    const started = gen(v)
    const t0 = now()
    const run: Promise<void> = (async () => {
      set(v, { ...view[v], status: 'warming' })
      const stale = () => gen(v) !== started
      let outcome: string
      let tools: CuratedTool[] = []
      try {
        if (!(await isConnected(key, v))) {
          if (!stale()) clear(v)
          return
        }
        const res = await (await runtime(v)).listTools(v, { timeoutMs: CALL_TIMEOUT_MS })
        if (stale()) return
        if (res.ok) {
          const curated = curateVendorTools(v, res.value)
          tools = curated.tools
          listed.set(v, new Map(curated.tools.map((t) => [t.entry.vendorTool, t.summary])))
          set(v, { status: 'ready', tools, missing: [...curated.missing, ...curated.refused] })
          outcome = 'ok'
        } else if (res.failure === 'reauthorize') {
          needsReconnect(v)
          outcome = res.failure
        } else if (res.failure === 'disconnected') {
          clear(v)
          outcome = res.failure
        } else {
          set(v, { status: 'error', tools: [], missing: [] })
          outcome = res.failure
        }
      } catch {
        if (stale()) return
        set(v, { status: 'error', tools: [], missing: [] })
        outcome = 'error'
      }
      recordJournalEvent({
        category: 'request',
        type: 'request:connector-warm',
        conversationId: null,
        payload: {
          vendor: v,
          outcome,
          ms: Math.round(now() - t0),
          tools: tools.length,
          bytes: toolsArrayBytes(tools),
        },
      })
    })().finally(() => {
      if (warming.get(v) === run) warming.delete(v)
    })
    warming.set(v, run)
    return run
  }

  interface TurnBudget {
    /** Calls, result size, tool time and spend, shared by every connector tool. */
    limits: ConnectorTurnBudget
    /** The vendors this turn was built for: nothing outside them runs. */
    vendors: ReadonlySet<ChatVendorId>
    approvals: TurnApprovals
    /** Calls the user allowed (or covered by trust) this turn, by call id. */
    cleared: Set<string>
    /**
     * "<Connector>, for this reply": connectors whose later requests this turn
     * run unasked, each with the store generation it was granted in. Held here,
     * so it ends with the turn (answered, stopped, failed or expired); a lock,
     * logout or profile switch bumps the generation and voids it mid-turn too.
     * Requests only: a review card still asks.
     */
    replyTrust: Map<ChatVendorId, number>
    /** Dev builds only: raw vendor results by call id, for the fixture-capture button. */
    devRawResult?: Map<string, unknown>
  }

  const cardKey = (call: ClientToolCall, ctx: ClientToolContext) =>
    `${ctx.messageId ?? ''}:${call.callId}`

  // The checks execute makes without calling anyone. A call that would be
  // refused anyway asks the user nothing; execute returns its refusal.
  function precheck(
    call: ClientToolCall,
    budget: TurnBudget,
  ): { vendorId: ChatVendorId; args: Record<string, unknown> } | null {
    const vendorId = parseConnectorToolName(call.name)?.vendorId
    if (!vendorId || view[vendorId].status === 'needs-reconnect') return null
    if (!budget.vendors.has(vendorId)) return null
    const allowed = allowedChatCall(call.name, listed.get(vendorId) ?? new Map())
    if (!allowed) return null
    const args = parseArgs(call.arguments)
    // The request card is the checkpoint for what goes to the vendor, so it
    // shows the defaults the call will carry, not just the model's arguments.
    return args ? { vendorId, args: withDefaultArgs(allowed.tool, args) } : null
  }

  function journalApproval(
    call: ClientToolCall,
    ctx: ClientToolContext,
    vendorId: ChatVendorId,
    decision: 'allow' | 'always' | 'deny' | 'expired',
    scope: 'once' | 'reply' | 'chat' | 'all' | 'trusted-reply' | 'trusted-chat' | 'trusted-all',
    t0: number,
  ): void {
    recordJournalEvent({
      category: 'request',
      type: 'request:connector-approval',
      conversationId: ctx.conversationId,
      payload: { vendor: vendorId, tool: call.name, decision, scope, ms: Math.round(now() - t0) },
    })
  }

  function request(
    call: ClientToolCall,
    ctx: ClientToolContext,
    budget: TurnBudget,
  ): Promise<RequestDecision> | null {
    if (!getConnectorSettings().askBeforeLookup) return null
    const pre = precheck(call, budget)
    if (!pre) return null
    const { vendorId, args } = pre
    const key = cardKey(call, ctx)
    const t0 = now()
    const base = {
      key,
      messageId: ctx.messageId ?? '',
      callId: call.callId,
      itemId: call.seatId ?? call.itemId,
      vendor: vendorId,
      tool: call.name,
    }
    const trusted = getConnectorSettings().trustedEverywhere.includes(vendorId)
      ? 'all'
      : store.isChatTrusted(ctx.conversationId, vendorId)
        ? 'chat'
        : budget.replyTrust.get(vendorId) === store.generation()
          ? 'reply'
          : null
    if (trusted) {
      budget.cleared.add(call.callId)
      store.setActivity({ ...base, status: 'waiting', trusted })
      journalApproval(call, ctx, vendorId, 'allow', `trusted-${trusted}`, t0)
      return null
    }
    const arg = argRows(call.name, args)[0]?.value
    store.setActivity({ ...base, status: 'waiting', ...(arg !== undefined ? { arg } : {}) })
    return store
      .ask({ ...base, stage: 'request', conversationId: ctx.conversationId, args }, ctx.signal)
      .then((answer): RequestDecision => {
        switch (answer) {
          case 'allow':
            budget.cleared.add(call.callId)
            journalApproval(call, ctx, vendorId, 'allow', 'once', t0)
            return 'allow'
          case 'always-reply':
            budget.cleared.add(call.callId)
            budget.replyTrust.set(vendorId, store.generation())
            journalApproval(call, ctx, vendorId, 'always', 'reply', t0)
            return 'allow'
          case 'always-chat':
          case 'always-all': {
            const everywhere = answer === 'always-all'
            budget.cleared.add(call.callId)
            if (everywhere) setTrustedEverywhere(vendorId, true)
            // A card answers each of a connector's lines with the scope: the
            // chat saves it once.
            else if (
              ctx.conversationId !== null &&
              !store.isChatTrusted(ctx.conversationId, vendorId)
            ) {
              store.trustChat(ctx.conversationId, vendorId)
              budget.approvals.onTrustChat?.(vendorId)
            }
            journalApproval(call, ctx, vendorId, 'always', everywhere ? 'all' : 'chat', t0)
            // The same connector's other cards in this round are covered now.
            store.allowCovered(ctx.conversationId, vendorId, everywhere)
            return 'allow'
          }
          case 'covered-chat':
          case 'covered-all': {
            const scope = answer === 'covered-all' ? 'all' : 'chat'
            budget.cleared.add(call.callId)
            store.patchActivity(key, { trusted: scope })
            journalApproval(call, ctx, vendorId, 'allow', `trusted-${scope}`, t0)
            return 'allow'
          }
          case 'deny':
            // A declined call never reaches the vendor, so its slot is freed.
            budget.limits.release(vendorId)
            store.patchActivity(key, { status: 'denied' })
            journalApproval(call, ctx, vendorId, 'deny', 'once', t0)
            return 'deny'
          default:
            budget.limits.release(vendorId)
            store.patchActivity(key, { status: 'expired' })
            journalApproval(call, ctx, vendorId, 'expired', 'once', t0)
            return 'expired'
        }
      })
      .catch((err: unknown) => {
        // Stopped (or the session ended) while it waited: it never ran.
        budget.limits.release(vendorId)
        store.patchActivity(key, { status: 'not-run' })
        throw err
      })
  }

  function review(
    call: ClientToolCall,
    sent: string,
    ctx: ClientToolContext,
    budget: TurnBudget,
  ): Promise<ReviewDecision> | null {
    if (!getConnectorSettings().reviewResults) return null
    const parsed = parseConnectorToolName(call.name)
    if (!parsed) return null
    const { vendorId } = parsed
    const key = cardKey(call, ctx)
    const t0 = now()
    if (budget.approvals.attested) budget.approvals.onAttestedReview?.()
    const journal = (decision: 'send' | 'dont-send' | 'expired') =>
      recordJournalEvent({
        category: 'request',
        type: 'request:connector-review',
        conversationId: ctx.conversationId,
        payload: { vendor: vendorId, tool: call.name, decision, ms: Math.round(now() - t0) },
      })
    return store
      .ask(
        {
          key,
          messageId: ctx.messageId ?? '',
          conversationId: ctx.conversationId,
          callId: call.callId,
          itemId: call.seatId ?? call.itemId,
          vendor: vendorId,
          tool: call.name,
          args: withDefaultArgs(parsed.tool, parseArgs(call.arguments) ?? {}),
          stage: 'review',
          sent,
          attested: budget.approvals.attested,
          ...(import.meta.env.DEV ? { devRawResult: budget.devRawResult?.get(call.callId) } : {}),
        },
        ctx.signal,
      )
      .then((answer): ReviewDecision => {
        if (answer === 'send') {
          journal('send')
          return 'send'
        }
        if (answer === 'dont-send') {
          store.patchActivity(key, { status: 'not-sent', items: [] })
          journal('dont-send')
          return 'dont-send'
        }
        store.patchActivity(key, { status: 'expired', items: [] })
        journal('expired')
        return 'expired'
      })
      .catch((err: unknown) => {
        store.patchActivity(key, { status: 'not-sent', items: [] })
        throw err
      })
  }

  // Whatever a call returns rides the next round's body: a result is counted
  // as reading (record), and every other text, a refusal or a failure,
  // against the node's bound alone (account).
  async function execute(
    call: ClientToolCall,
    ctx: ClientToolContext,
    budget: TurnBudget,
  ): Promise<string | ToolRefusal> {
    const done = { recorded: false }
    const out = await run(call, ctx, budget, done)
    if (!done.recorded) budget.limits.account(typeof out === 'string' ? out : out.output)
    return out
  }

  async function run(
    call: ClientToolCall,
    ctx: ClientToolContext,
    budget: TurnBudget,
    done: { recorded: boolean },
  ): Promise<string | ToolRefusal> {
    const t0 = now()
    const parsed = parseConnectorToolName(call.name)
    const vendorId = parsed?.vendorId
    const label = vendorId ? CONNECTOR_LABELS[vendorId] : 'The connector'
    const journal = (outcome: string, chars = 0) =>
      recordJournalEvent({
        category: 'request',
        type: 'request:connector-call',
        conversationId: ctx.conversationId,
        payload: {
          vendor: vendorId ?? null,
          tool: call.name,
          outcome,
          ms: Math.round(now() - t0),
          bytes: chars,
        },
      })
    try {
      // A vendor whose grant was refused earlier this turn (or tab) says so
      // again rather than looking unlisted; nothing is sent either way.
      if (vendorId && view[vendorId].status === 'needs-reconnect') {
        journal('reauthorize')
        return failureText(label, 'reauthorize', vendorId)
      }
      // Not on for this chat when the turn was built: whatever the model
      // asks for, a vendor the user didn't turn on here is never called.
      if (vendorId && !budget.vendors.has(vendorId)) {
        journal('disconnected')
        return failureText(label, 'disconnected', vendorId)
      }
      // Independent of what the round offered: only an allowlisted, listed,
      // not-destructive tool runs, and the server is called with the
      // allowlist's own name for it, never the model's string.
      const allowed = vendorId
        ? allowedChatCall(call.name, listed.get(vendorId) ?? new Map())
        : null
      if (!allowed) {
        journal('refused')
        return `${call.name} is not an allowed read-only connector tool, so this call was not run.`
      }
      const v = allowed.vendorId
      const key = deps.key()
      if (!key || !budget.vendors.has(v) || !(await isConnected(key, v))) {
        clear(v)
        journal('disconnected')
        return failureText(label, 'disconnected', v)
      }
      const modelArgs = parseArgs(call.arguments)
      if (modelArgs === null) {
        journal('bad-arguments')
        return `The arguments for ${call.name} were not a JSON object, so the call was not run.`
      }
      // The checkpoint holds even if the loop skipped the prompt: with "ask"
      // on, only a call the user allowed (or a connector they trust) reaches
      // the vendor.
      if (getConnectorSettings().askBeforeLookup && !budget.cleared.has(call.callId)) {
        journal('unapproved')
        return CONNECTOR_DECLINED_OUTPUT
      }
      const args = withDefaultArgs(allowed.tool, modelArgs)
      // The loop admitted this call at plan time; what's checked here is what
      // an earlier call in the same phase may have used up since: the reading
      // budget and the tool time. Also the backstop for a call run outside
      // the loop.
      const allowance = budget.limits.allowance()
      const refused = allowance.ok ? budget.limits.startCall(v) : allowance.reason
      if (refused !== null || !allowance.ok) {
        const reason = refused ?? 'reading'
        journal(`limit:${reason}`)
        return refusal(reason, CONNECTOR_LABELS[v], call.name)
      }
      const line = cardKey(call, ctx)
      const prior = store.getActivity(line)
      store.setActivity({
        key: line,
        messageId: ctx.messageId ?? '',
        callId: call.callId,
        itemId: call.seatId ?? call.itemId,
        vendor: v,
        tool: call.name,
        ...(prior?.trusted ? { trusted: prior.trusted } : {}),
        status: 'running',
      })
      // Only the vendor call counts toward the turn's tool time: a user
      // deciding on a card, and the model's rounds, never do.
      const started = now()
      const res = await (async () => {
        try {
          return await (
            await runtime(v)
          ).callTool(v, allowed.tool.vendorTool, args, {
            signal: ctx.signal,
            timeoutMs: CALL_TIMEOUT_MS,
            maxChars: allowance.chars,
          })
        } finally {
          budget.limits.addToolMs(now() - started)
        }
      })()
      if (!res.ok) {
        if (res.failure === 'reauthorize') needsReconnect(v)
        journal(res.failure)
        store.patchActivity(line, { status: 'failed', items: [] })
        const text = failureText(label, res.failure, v, res.retryAfterSec)
        // The vendor refused it: kept on the line as not run (a limit), so a
        // reload doesn't show a lookup that returned nothing as done, and
        // withdrawn for the rest of the turn.
        if (res.failure === 'rate-limited') {
          budget.limits.markRateLimited(v)
          return { refused: 'limit', output: text }
        }
        return text
      }
      if (import.meta.env.DEV) budget.devRawResult?.set(call.callId, res.value)
      done.recorded = true
      const output = budget.limits.record(
        formatConnectorResult(label, res.value, {
          project: allowed.tool.project,
          cap: allowance.chars,
        }),
      )
      journal(res.value.isError ? 'vendor-error' : 'ok', output.length)
      const found = extractItems(call.name, output)
      store.patchActivity(
        line,
        res.value.isError
          ? { status: 'failed', items: [] }
          : { status: 'done', items: found.kind === 'items' ? found.items : [] },
      )
      return output
    } catch {
      journal('error')
      return `${label} failed unexpectedly, so this call returned nothing. Answer from what you already have.`
    }
  }

  function toClientTool(t: CuratedTool, budget: TurnBudget): ClientTool {
    const label = CONNECTOR_LABELS[t.vendorId]
    const approval: ToolApproval = {
      request: (call, ctx) => request(call, ctx, budget),
      review: (call, sent, ctx) => review(call, sent, ctx, budget),
      declinedOutput: CONNECTOR_DECLINED_OUTPUT,
    }
    return {
      definition: t.definition,
      maxCalls: Math.min(
        t.entry.maxCalls ?? CONNECTOR_VENDOR_MAX_CALLS,
        CONNECTOR_VENDOR_MAX_CALLS,
      ),
      isOffered: (gate) => !gate.suppressTools && gate.modelSupportsTools,
      execute: (call, ctx) => execute(call, ctx, budget),
      budgeted: true,
      // Only a call the executor would otherwise run is put to the budget:
      // refusals of its own (not on for this chat, off the allowlist) keep
      // their own wording.
      admit: (call) => {
        if (!precheck(call, budget)) return null
        const reason = budget.limits.admit(t.vendorId)
        return reason ? refusal(reason, label, call.name) : null
      },
      available: () => budget.limits.available(t.vendorId),
      forceAnswer: {
        output: forceAnswerText(t.definition.name, label),
        journalType: 'request:connector-force-answer',
      },
      // Large, sensitive, and a replay on a turn that doesn't offer the tool
      // would demote it to a user-role <app_record> with user-turn authority.
      saveOutput: false,
      unansweredReason: 'connector-unanswered',
      approval,
    }
  }

  async function vendorTools(
    v: ChatVendorId,
    key: ConnectorsKey,
    budget: TurnBudget,
  ): Promise<ClientTool[]> {
    if (!(await isConnected(key, v))) {
      clear(v)
      return []
    }
    if (view[v].status !== 'ready') {
      await Promise.race([warm(v), new Promise((r) => setTimeout(r, warmWaitMs))])
    }
    if (view[v].status !== 'ready') {
      recordJournalEvent({
        category: 'request',
        type: 'request:connector-omitted',
        conversationId: null,
        payload: { vendor: v, status: view[v].status },
      })
      return []
    }
    return view[v].tools.map((t) => toClientTool(t, budget))
  }

  return {
    warm: async (vendors) => {
      for (const v of vendors) wanted.add(v)
      await Promise.all(vendors.map((v) => warm(v)))
    },
    toolsForTurn: async (
      vendors,
      approvals = { conversationId: null, chatTrusted: [], attested: null },
      limits,
    ) => {
      const key = deps.key()
      if (!key) return []
      if (approvals.conversationId !== null) {
        store.seedChatTrust(approvals.conversationId, approvals.chatTrusted)
      }
      const on = new Set(vendors)
      for (const v of on) wanted.add(v)
      // One budget per turn, shared by every connector tool the turn offers.
      // A declined call frees its slot: the limits bound vendor calls, and a
      // declined one makes none (its tool's per-turn cap still counts it).
      const budget: TurnBudget = {
        limits:
          limits ??
          createConnectorTurnBudget({
            contextWindow: null,
            maxOutputTokens: DEFAULT_MAX_OUTPUT_TOKENS,
            boundVersion: 1,
            defersFit: false,
          }),
        vendors: on,
        approvals,
        cleared: new Set(),
        replyTrust: new Map(),
        ...(import.meta.env.DEV ? { devRawResult: new Map<string, unknown>() } : {}),
      }
      // Vendor order is fixed, whatever order the chat lists them in, so the
      // same set always yields the same tools[] bytes.
      const perVendor = await Promise.all(
        CHAT_VENDOR_IDS.filter((v) => on.has(v)).map((v) => vendorTools(v, key, budget)),
      )
      return perVendor.flat()
    },
    reset: () => {
      for (const v of CHAT_VENDOR_IDS) forget(v)
      wanted.clear()
      unlisten?.()
      unlisten = null
    },
    view: () => view,
    connectedAmong: async (vendors) => {
      // What it learns here is cached, so it must hear when a connection changes.
      listen()
      const key = deps.key()
      if (!key) return []
      const on = await Promise.all(vendors.map((v) => isConnected(key, v)))
      return vendors.filter((_, i) => on[i])
    },
    connection: (v) => connection.get(v),
    offeredBytes: (vendors) =>
      CHAT_VENDOR_IDS.reduce(
        (n, v) =>
          vendors.includes(v) && view[v].status === 'ready'
            ? n + toolsArrayBytes(view[v].tools)
            : n,
        0,
      ),
    subscribe: (listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  }
}

// Names the connector (for the folder, by its own name), and reconnects from
// the toast: the folder straight from the click — its permission prompt needs
// the user gesture, which lasts the few milliseconds the cached import takes —
// and the hosted vendors through Settings → Connectors, where the sign-in
// popup has its waiting and Cancel states.
export function showReconnectToast(vendorId: ChatVendorId, label: string): void {
  const show = (folder: { name: string | null; reconnect: () => void } | null) => {
    const what = folder?.name ?? label
    toast(`${label} needs reconnecting`, {
      id: `connector-reconnect-${vendorId}`,
      description:
        vendorId === 'folder'
          ? `Chats can't read ${what} until you allow access again.`
          : vendorId === 'drive'
            ? 'Signed out of Google. Your picked files are kept.'
            : `Chats can't use ${label} until you reconnect.`,
      duration: Infinity,
      action: {
        label: 'Reconnect',
        onClick: () =>
          folder
            ? folder.reconnect()
            : void import('../chat/settings-open-signal.ts').then((m) =>
                m.requestSettingsOpen('connectors'),
              ),
      },
    })
  }
  if (vendorId !== 'folder') {
    show(null)
    return
  }
  // The folder's runtime is what reported the lapse, so its module is loaded.
  void import('./folder/folder.ts')
    .then((m) => {
      const controller = m.folderController()
      show({ name: controller.view().name, reconnect: () => void controller.reconnect() })
    })
    .catch(() => show(null))
}

let shared: ChatConnectors | null = null

function chatConnectors(): ChatConnectors {
  shared ??= createChatConnectors({
    // The local folder and Google Drive are served in the browser, not over
    // MCP; each is its own chunk, loaded only once a vendor it serves is
    // enabled for chat.
    runtime: (vendorId) =>
      vendorId === 'folder'
        ? import('./folder/runtime.ts').then((m) => m.folderRuntime())
        : vendorId === 'drive'
          ? import('./drive/runtime.ts').then((m) => m.driveRuntime())
          : import('./mcp-runtime.ts').then((m) => m.connectorRuntime()),
    key: connectorsKey,
    hasConnection: (key, vendorId) =>
      vendorId === 'folder'
        ? import('./folder/store.ts').then((m) => m.hasFolder(key.credentialId))
        : vendorId === 'drive'
          ? // A build without Google's config never offers Drive, whatever is stored.
            driveConfig() === null
            ? Promise.resolve(false)
            : hasConnectorConnection(key.credentialId, vendorId)
          : hasConnectorConnection(key.credentialId, vendorId),
    onNeedsReconnect: showReconnectToast,
  })
  return shared
}

export function warmConnectorTools(vendors: readonly ChatVendorId[]): Promise<void> {
  return chatConnectors().warm(vendors)
}

export function connectorToolsForTurn(
  vendors: readonly ChatVendorId[],
  approvals?: TurnApprovals,
  limits?: ConnectorTurnBudget,
): Promise<ClientTool[]> {
  return chatConnectors().toolsForTurn(vendors, approvals, limits)
}

export function connectedConnectors(vendors: readonly ChatVendorId[]): Promise<ChatVendorId[]> {
  return chatConnectors().connectedAmong(vendors)
}

export function resetConnectorTools(): void {
  shared?.reset()
  // The last session's open prompts go unanswered (their turns end with
  // nothing more charged) and its chips and chat trust are forgotten.
  defaultTurnStore.reset()
}

/** The shared cache, for the composer hook (use-connector-tools.ts) and the dev page. */
export const connectorToolsStore = {
  subscribe: (listener: () => void) => chatConnectors().subscribe(listener),
  getBytes: (vendors: readonly ChatVendorId[]) => chatConnectors().offeredBytes(vendors),
  getView: () => chatConnectors().view(),
  connection: (vendorId: ChatVendorId) => chatConnectors().connection(vendorId),
}
